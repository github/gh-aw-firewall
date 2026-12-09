'use strict';

const { runClassifierAttempts } = require('./routing-classifier-attempts');
const { assertPlanningRequestSize, validateClassifyResponse } = require('./routing-contract');
const { selectDecisionClassifier, supportsDecisionClassifier } = require('./routing-decision-classifier');
const { deepFreezeJson, mapPlannerFailure } = require('./routing-stages');

function sanitizeConversationString(value) {
  if (typeof value !== 'string') return value;
  return value
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/(\bBearer\s+)[^\s,;'"{}\[\]<>]+/gi, '$1[REDACTED]')
    .replace(/(\b(?:api[_-]?key|password|token|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token)\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;'"{}\[\]<>]+)/gi, '$1[REDACTED]')
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}(?![A-Za-z0-9_-])/g, '[REDACTED_TOKEN]')
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, '[REDACTED_TOKEN]');
}

function sanitizeConversationPayload(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return sanitizeConversationString(value);
  if (Array.isArray(value)) return value.map(sanitizeConversationPayload);
  if (typeof value === 'object') {
    const sanitized = {};
    for (const [key, item] of Object.entries(value)) {
      sanitized[key] = typeof item === 'string' &&
        /^(?:api[_-]?key|password|token|secret|client[_-]?secret|access[_-]?token|refresh[_-]?token|id[_-]?token)$/i.test(key)
        ? '[REDACTED]' : sanitizeConversationPayload(item);
    }
    return sanitized;
  }
  return value;
}

async function classifyRouting({
  conversation, pool, planner, executor, observer, eligibilityRequest,
  callPlanner, policy, signal, deadline, clock, attemptTimeoutMs, maxAttempts, purpose, onAttempt, reserveAttempt,
}) {
  const sanitizedConversation = sanitizeConversationPayload(conversation);
  const classifyRequest = deepFreezeJson({ conversation: sanitizedConversation, models: pool.choices });
  assertPlanningRequestSize(classifyRequest);

  const includeDecisionPlan = supportsDecisionClassifier(pool.snapshot.provider);
  let classifierPlan;
  try {
    const rawPlan = await callPlanner(({ signal: phaseSignal, timeoutMs }) =>
      planner.classify(classifyRequest, { signal: phaseSignal, timeoutMs, includeDecisionPlan }));
    classifierPlan = validateClassifyResponse(rawPlan, pool.choices);
  } catch (error) {
    if (error?.statusCode === 422 && error.body?.code === 'no_route') {
      return { classification: null, successfulClassifier: null, degradedReason: 'no_route', actualAttempts: 0 };
    }
    mapPlannerFailure(error, 'classify');
  }

  const decisionCandidate = selectDecisionClassifier(classifierPlan, { snapshot: pool.snapshot, eligibilityRequest, policy });
  return runClassifierAttempts({
    classifierPlan, decisionCandidate, pool, executor, observer, eligibilityRequest,
    signal, deadline, clock, attemptTimeoutMs, maxAttempts, purpose, onAttempt, reserveAttempt,
  });
}

module.exports = { classifyRouting };
