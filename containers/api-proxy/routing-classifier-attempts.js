'use strict';

const { logRequest } = require('./logging');
const { getModelReasoning } = require('./model-reasoning');
const { isValidRequestId } = require('./request-headers');
const {
  diagnoseAnthropicClassifierRejection, extractClassifierOutput, preflightClassifierRequest,
} = require('./routing-classifier');
const { decodeDecisionResponse, logDecisionOutcome } = require('./routing-decision-classifier');
const { validateClassifierOutput } = require('./routing-contract');
const { createRoutingError, RoutingError } = require('./routing-errors');
const { recordClassifierAttempt } = require('./routing-observation-records');
const { runBoundedOperation } = require('./routing-planner');

const ROUTER_PHASE_RESERVE_MS = 5_000;
const CLASSIFIER_ATTEMPT_TIMEOUT_MS = 30_000;
const CLASSIFIER_MAX_ATTEMPTS = 2;
const PURPOSE = 'routing_classification';

function getResponseRequestId(headers) {
  if (!headers || typeof headers !== 'object') return undefined;
  const value = headers['x-request-id']
    ?? Object.entries(headers).find(([name]) => name.toLowerCase() === 'x-request-id')?.[1];
  return isValidRequestId(value) && /^[A-Za-z0-9]/.test(value) ? value : undefined;
}

function logAnthropicClassifierRejection(mapping, result) {
  if (mapping.provider !== 'anthropic' || mapping.protocol !== 'messages') return;
  try {
    const event = diagnoseAnthropicClassifierRejection(result.body);
    if (!event) return;
    const requestId = getResponseRequestId(result.headers);
    logRequest('warn', event, {
      ...(requestId ? { request_id: requestId } : {}),
      provider: 'anthropic',
      model: mapping.choice.model,
      status: result.statusCode,
    });
  } catch {
    // Missing or failing diagnostics must not affect routing execution.
  }
}

function computeRouterDeadline(now, deadline) {
  const remaining = Math.max(0, deadline - now);
  if (remaining <= 1) return deadline;
  const reserve = Math.min(ROUTER_PHASE_RESERVE_MS, Math.max(1, Math.floor(remaining / 4)));
  return Math.max(now + 1, deadline - reserve);
}

function isClassifierAvailabilityFailure(result) {
  return result?.availabilityFailure === true ||
    (Number.isInteger(result?.statusCode) && result.statusCode >= 500);
}

function classifierTimeoutError() {
  const error = new Error('Classifier request timed out');
  error.code = 'ETIMEDOUT';
  return error;
}

async function runClassifierAttempts({
  classifierPlan, decisionCandidate, pool, executor, observer, eligibilityRequest,
  signal, deadline, clock, attemptTimeoutMs, maxAttempts, purpose, onAttempt, reserveAttempt,
}) {
  let classification = null;
  let successfulClassifier = null;
  let degradedReason = null;
  let actualAttempts = 0;
  let capacityExclusions = 0;
  const candidates = classifierPlan.ranked_choices.map(({ id }) => ({ mapping: pool.byId[id] }));
  if (decisionCandidate) candidates.unshift(decisionCandidate);
  for (const candidate of candidates) {
    if (actualAttempts >= maxAttempts) break;
    const { mapping } = candidate;
    const isDecision = candidate === decisionCandidate;
    let request = candidate.request;
    if (!isDecision) {
      if (!Number.isInteger(mapping.contextWindow) || mapping.contextWindow <= 0) {
        capacityExclusions++;
        continue;
      }
      const preflight = preflightClassifierRequest(mapping, classifierPlan);
      if (!preflight.eligible) {
        capacityExclusions++;
        continue;
      }
      request = preflight.request;
    }

    const releaseAttempt = reserveAttempt?.();
    if (reserveAttempt && !releaseAttempt) {
      degradedReason = 'max_runs_reserved';
      break;
    }
    let result;
    try {
      result = await runBoundedOperation(
        ({ signal: phaseSignal, timeoutMs }) => {
          actualAttempts++;
          onAttempt?.(actualAttempts);
          recordClassifierAttempt(observer, { purpose, attempt: actualAttempts, mapping });
          return executor.execute({
            path: request.path,
            body: request.body,
            purpose,
            classifierKind: isDecision ? 'decision' : 'generative',
            provider: mapping.provider,
            awfEligibility: eligibilityRequest.awfEligibility,
            awfEligibilityScope: eligibilityRequest.awfEligibilityScope,
            ...(isDecision ? {} : { awfReasoning: getModelReasoning(mapping, mapping.provider) }),
          }, { signal: phaseSignal, timeoutMs });
        },
        {
          signal, deadline, clock, timeoutMs: attemptTimeoutMs, timeoutError: classifierTimeoutError,
        },
      );
    } catch (error) {
      if (error?.code === 'ETIMEDOUT' || error?.code === 'routing_timeout') {
        if (isDecision) {
          degradedReason = 'routing_timeout';
          logDecisionOutcome(mapping.choice.model, 'fallback', degradedReason);
        }
        if (error.code === 'ETIMEDOUT') continue;
      }
      if (error instanceof RoutingError) throw error;
      throw createRoutingError('provider_unavailable', 'Classifier execution was rejected by the provider path');
    } finally {
      releaseAttempt?.();
    }

    if (result?.terminal) {
      throw createRoutingError(
        result.terminal.code,
        result.terminal.detail || 'Classifier execution was rejected by a native guard',
      );
    }
    if (isDecision ? result?.availabilityFailure === true : isClassifierAvailabilityFailure(result)) {
      if (isDecision) {
        degradedReason = 'decision_classifier_unavailable';
        logDecisionOutcome(mapping.choice.model, 'fallback', degradedReason);
      }
      continue;
    }
    if (!Number.isInteger(result?.statusCode) || result.statusCode < 200 || result.statusCode >= 300) {
      throw createRoutingError('provider_unavailable', 'Classifier execution failed in the provider path');
    }

    if (isDecision) {
      const decoded = result.responseTooLarge
        ? { reason: 'classifier_response_too_large' }
        : decodeDecisionResponse(candidate.protocol, result.body, classifierPlan.decision_plan.questions);
      if (!decoded.classification) {
        degradedReason = decoded.reason;
        logDecisionOutcome(mapping.choice.model, 'fallback', degradedReason);
        continue;
      }
      classification = decoded.classification;
    } else {
      const rawOutput = extractClassifierOutput(mapping.protocol, result.body);
      classification = rawOutput === null ? null : validateClassifierOutput(rawOutput);
      if (classification === null) logAnthropicClassifierRejection(mapping, result);
    }
    if (classification !== null) {
      successfulClassifier = { model: mapping.choice.model, effort: mapping.effort ?? null };
    }
    degradedReason = classification === null ? 'invalid_classifier_output' : null;
    break;
  }

  if (classification === null && degradedReason === null) {
    degradedReason = actualAttempts === 0 && capacityExclusions > 0
      ? 'classifier_capacity_exhausted'
      : 'classifier_attempts_exhausted';
  }
  return { classification, successfulClassifier, degradedReason, actualAttempts };
}

module.exports = {
  CLASSIFIER_ATTEMPT_TIMEOUT_MS,
  CLASSIFIER_MAX_ATTEMPTS,
  PURPOSE,
  ROUTER_PHASE_RESERVE_MS,
  computeRouterDeadline,
  runClassifierAttempts,
};
