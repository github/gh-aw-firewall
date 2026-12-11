'use strict';

const { selectFallbackCandidate, buildFallbackCandidates } = require('./fallback-candidate-selection');
const { attemptKey } = require('./model-fallback-chain');
const { sanitizeForLog } = require('./logging');
const { createProtocolTranslation } = require('./upstream-protocol-translation');
const { createFallbackDispatch } = require('./fallback-dispatch');
const { giveUp } = require('./fallback-exhaustion');

function createFallbackDecisionTracking({ origin, requestId, exclude }, {
  assessCandidate, observeDecision, logRequest,
}, state) {
  const recordExhaustion = () => {
    if (state.exhausted || !state.lastDecision) return;
    state.exhausted = true;
    observeDecision(state.lastDecision.candidate, 'exhausted', state.lastDecision.assessment);
  };
  const logSkip = (candidate, skipReason, assessment = null) => {
    exclude.add(attemptKey(candidate.provider, candidate.model));
    const observedCandidate = skipReason === 'guard_rejected'
      ? { provider: candidate.provider, model: null } : candidate;
    assessment ||= assessCandidate(observedCandidate, null);
    state.lastDecision = { candidate: observedCandidate, assessment };
    observeDecision(observedCandidate, 'skipped', assessment);
    logRequest?.('warn', 'model_fallback_skipped', {
      request_id: requestId,
      provider: origin.provider,
      entry: candidate.entry,
      candidate_provider: candidate.provider,
      candidate_model: candidate.model,
      reason: skipReason,
      message: `Fallback entry "${candidate.entry}" skipped: ${skipReason}`,
    });
  };
  return { recordExhaustion, logSkip };
}

function recordFallback(candidate, {
  req, attempted, fallbackSource, current, provider, requestId, reason, statusCode, failures,
}, { metrics, logRequest }) {
  const requested = attempted[0];
  const attempt = attempted.length;
  if (fallbackSource === 'automatic') {
    req.awfAutomaticRecoveryCount = (req.awfAutomaticRecoveryCount ||
      (req.awfRecoveryAttempts ? 1 : 0)) + 1;
  }
  req.awfModelFallback = {
    requested_model: sanitizeForLog(req.awfRequestedModelSelector || requested.model),
    requested_provider: requested.provider,
    model: candidate.model,
    provider: candidate.provider,
    attempt,
    reason,
    ...(statusCode !== null ? { status: statusCode } : {}),
    from_model: current.model,
    from_provider: provider,
    failures,
  };
  req.awfRouting?.onModelFallback?.(req.awfModelFallback);
  if (typeof logRequest === 'function') {
    logRequest('warn', 'model_fallback', {
      request_id: requestId,
      provider,
      from_model: sanitizeForLog(current.model),
      to_model: sanitizeForLog(candidate.model),
      from_provider: provider,
      to_provider: candidate.provider,
      requested_model: sanitizeForLog(req.awfRequestedModelSelector || requested.model),
      requested_provider: requested.provider,
      attempt,
      reason,
      ...(statusCode !== null ? { status: statusCode } : {}),
      message: `Upstream ${statusCode !== null ? `returned ${statusCode}` : 'request failed'} for model "${current.model}"` +
        `${candidate.provider !== provider ? ` on ${provider}` : ''}; falling back to "${candidate.model}"` +
        `${candidate.provider !== provider ? ` on ${candidate.provider}` : ''}`,
    });
  }
  if (candidate.provider !== provider) {
    // Active-request accounting follows the serving provider.
    metrics.gaugeDec('active_requests', { provider });
    metrics.gaugeInc('active_requests', { provider: candidate.provider });
  }
}

function createModelFallback(context, dependencies, state) {
  const {
    req, res, provider, requestId, cancellation, origin, isPermitted, fallbackSource, chain, current, attempted,
  } = context;
  const {
    getBody, getRequestHeaders, getProviderAdapter, observeDecision,
  } = dependencies;

  return ({ statusCode = null, reason = 'upstream_error', abandon = null } = {}) => {
    if (cancellation.cancelled || state.fallbackTriggered || res.headersSent) return false;
    state.fallbackTriggered = true;
    const failure = {
      provider,
      model: current.model,
      reason,
      ...(statusCode !== null ? { status: statusCode } : {}),
    };
    const failures = [...origin.failures, failure];
    const candidates = buildFallbackCandidates({
      fallbackSource, chain, reason, req, attempted, provider, origin, isPermitted,
    });
    const exclude = new Set();
    const { recordExhaustion, logSkip } = createFallbackDecisionTracking(
      { origin, requestId, exclude }, dependencies, state,
    );
    const nextAttempts = (candidate) => [...attempted, { provider: candidate.provider, model: candidate.model }];
    const nextOrigin = { ...origin, failures };
    // Same-provider retries must read the live, budget-rewritten body and
    // headers, while origin retains the pre-budget request above.
    const translation = createProtocolTranslation({
      ...context, body: getBody(), requestHeaders: getRequestHeaders(), nextAttempts, nextOrigin,
    }, dependencies);
    const handleUnsupportedModel = fallbackSource === 'automatic' && reason === 'model_not_supported';
    const finishExhaustion = () => giveUp(context, dependencies, { recordExhaustion, abandon, handleUnsupportedModel });
    const dispatch = createFallbackDispatch(context, dependencies, translation, {
      accept(candidate, assessment) {
        observeDecision(candidate, 'accepted', assessment);
        recordFallback(candidate, { ...context, reason, statusCode, failures }, dependencies);
      },
      logSkip,
      continueAfterFailure() {
        if (!tryCandidates()) finishExhaustion();
      },
    });

    function tryCandidates() {
      for (;;) {
        if (cancellation.cancelled) return false;
        const candidate = selectFallbackCandidate(candidates, {
          origin, provider, attempted, isPermitted, getProviderAdapter, exclude, onSkip: logSkip,
        });
        if (!candidate) return false;
        if (dispatch(candidate)) return true;
      }
    }

    if (tryCandidates()) return true;
    if (handleUnsupportedModel) {
      finishExhaustion();
      return true;
    }
    recordExhaustion();
    return false;
  };
}

module.exports = { createModelFallback };
