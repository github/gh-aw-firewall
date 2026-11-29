'use strict';

const { selectFallbackCandidate, buildFallbackCandidates } = require('./fallback-candidate-selection');
const { attemptKey } = require('./model-fallback-chain');
const { sanitizeForLog } = require('./logging');
const { createProtocolTranslation, assessCrossProviderFailure } = require('./upstream-protocol-translation');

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
  req, attempted, chain, current, provider, requestId, reason, statusCode, failures,
}, { metrics, logRequest }) {
  const requested = attempted[0];
  const attempt = attempted.length;
  const isAutomaticRecovery = !chain.includes(candidate.entry);
  if (isAutomaticRecovery) {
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
    if (isAutomaticRecovery) {
      logRequest('warn', 'model_substitution_deprecated', {
        request_id: requestId,
        provider,
        mechanism: 'automatic_model_recovery',
        original_model: sanitizeForLog(current.model),
        resolved_model: sanitizeForLog(candidate.model),
        reason,
        message: `Automatic model-recovery substitution ("${sanitizeForLog(current.model)}" → "${sanitizeForLog(candidate.model)}") is deprecated and will be removed in a future AWF release. Configure an explicit fallbackModels chain or POST /select-model instead.`,
      });
    }
  }
  if (candidate.provider !== provider) {
    // Active-request accounting follows the serving provider.
    metrics.gaugeDec('active_requests', { provider });
    metrics.gaugeInc('active_requests', { provider: candidate.provider });
  }
}

function createModelFallback(context, dependencies, state) {
  const {
    targetHost, upstreamPath, req, res, provider, requestId, startTime, span, requestSigner,
    hasRetried, modelNotSupportedRetryCount, targetScheme, codexCompatibility,
    wireApiCompatibility, wireApiSourceBody, wireApiEndpointRetryAttempted,
    protocolTranslation, cancellation, origin, isPermitted, chain, automaticRecovery, current, attempted,
  } = context;
  const {
    getBody, getRequestHeaders, getProviderAdapter, sendUpstreamRequest, failBrokerAuth,
    metrics, otel, logRequest, assessCandidate, observeDecision,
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
      chain, automaticRecovery, reason, req, attempted, provider, origin, isPermitted,
    });
    const exclude = new Set();
    const { recordExhaustion, logSkip } = createFallbackDecisionTracking(
      { origin, requestId, exclude }, { assessCandidate, observeDecision, logRequest }, state,
    );
    const nextAttempts = (candidate) => [...attempted, { provider: candidate.provider, model: candidate.model }];
    const nextOrigin = { ...origin, failures };
    let cancellationFinalized = false;
    const finalizeCancellation = () => {
      if (cancellationFinalized || cancellation.finalized) return;
      cancellationFinalized = true;
      cancellation.cancel();
      if (cancellation.responseStarted) otel.endSpan(span, 0);
    };
    // Same-provider retries must read the live, budget-rewritten body and
    // headers, while origin retains the pre-budget request above.
    const {
      buildSameProviderAttempt, buildOriginAttempt, buildCrossProviderAttempt, dispatchCrossProviderAttempt,
    } = createProtocolTranslation({
      body: getBody(), requestHeaders: getRequestHeaders(),
      targetHost, upstreamPath, req, res, provider, requestId, startTime, span, requestSigner,
      hasRetried, modelNotSupportedRetryCount, targetScheme, codexCompatibility,
      wireApiCompatibility, wireApiSourceBody, wireApiEndpointRetryAttempted,
      protocolTranslation, current, origin, chain, nextAttempts, nextOrigin,
    }, { assessCandidate, sendUpstreamRequest, getProviderAdapter });

    const giveUp = () => {
      recordExhaustion();
      if (!(automaticRecovery && reason === 'model_not_supported') && typeof abandon === 'function') {
        abandon();
        return;
      }
      if (res.headersSent) return;
      const duration = Date.now() - startTime;
      metrics.gaugeDec('active_requests', { provider });
      metrics.increment('requests_total', { provider, method: req.method, status_class: '5xx' });
      logRequest?.('error', 'model_fallback_exhausted', {
        request_id: requestId, provider, status: 502, duration_ms: duration,
      });
      otel.endSpan(span, 502);
      if (req.awfRouting) {
        req.awfRouting.localError = { code: 'model_fallback_exhausted', type: 'model_fallback_exhausted' };
      }
      res.writeHead(502, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
      res.end(JSON.stringify({
        error: {
          message: 'Upstream request failed and no fallback model could be dispatched',
          type: 'model_fallback_exhausted',
          code: 'model_fallback_exhausted',
        },
      }));
    };

    const tryCandidates = () => {
      for (;;) {
        if (cancellation.cancelled) return false;
        const candidate = selectFallbackCandidate(candidates, {
          origin, provider, attempted, isPermitted, getProviderAdapter, exclude, onSkip: logSkip,
        });
        if (!candidate) return false;
        const key = attemptKey(candidate.provider, candidate.model);
        if (candidate.provider === provider || candidate.provider === origin.provider) {
          let built = null;
          try {
            built = candidate.provider === provider
              ? buildSameProviderAttempt(candidate)
              : buildOriginAttempt(candidate);
          } catch {
            built = null;
          }
          if (!built) {
            exclude.add(key);
            logSkip(candidate, 'request_rewrite_failed');
            continue;
          }
          if (built.assessment.compatibility.status !== 'compatible') {
            logSkip(candidate, `fallback_${built.assessment.compatibility.status}`, built.assessment);
            continue;
          }
          observeDecision(candidate, 'accepted', built.assessment);
          recordFallback(candidate, { ...context, reason, statusCode, failures }, dependencies);
          built.dispatch();
          return true;
        }

        // Asynchronous target transforms finish before accepting a
        // cross-provider candidate; failed builds continue in chain order.
        let crossAssessment = null;
        buildCrossProviderAttempt(candidate, ({ upstreamPath: path, targetHost: host, targetScheme: scheme }) => {
          crossAssessment = assessCandidate(candidate, path, host, scheme);
          return crossAssessment.compatibility;
        }).then((built) => {
          if (cancellation.cancelled || res.headersSent || res.destroyed || res.writableEnded) {
            finalizeCancellation();
            return;
          }
          if (built.substitutedModel) {
            logRequest?.('warn', 'model_fallback_substitution_blocked', {
              request_id: requestId,
              provider: candidate.provider,
              model: candidate.model,
              substituted_model: built.substitutedModel,
              message: `Provider body transform tried to substitute "${built.substitutedModel}"; kept configured fallback "${candidate.model}"`,
            });
          }
          observeDecision(candidate, 'accepted', crossAssessment);
          recordFallback(candidate, { ...context, reason, statusCode, failures }, dependencies);
          dispatchCrossProviderAttempt(built, candidate);
        }, (err) => {
          if (cancellation.cancelled) {
            finalizeCancellation();
            return;
          }
          if (err?.code === 'token_broker_unavailable') {
            failBrokerAuth({ res, req, provider, span });
            return;
          }
          crossAssessment = assessCrossProviderFailure(candidate, err, crossAssessment, {
            origin, req, getProviderAdapter, assessCandidate,
          });
          logSkip(candidate, crossAssessment.compatibility.status !== 'compatible'
            ? `fallback_${crossAssessment.compatibility.status}` : 'request_build_failed', crossAssessment);
          if (res.headersSent || res.destroyed || res.writableEnded) {
            finalizeCancellation();
            return;
          }
          if (!tryCandidates()) giveUp();
        });
        return true;
      }
    };

    if (tryCandidates()) return true;
    if (automaticRecovery && reason === 'model_not_supported') {
      giveUp();
      return true;
    }
    recordExhaustion();
    return false;
  };
}

module.exports = { createModelFallback };
