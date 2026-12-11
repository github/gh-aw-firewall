'use strict';

const { assessCrossProviderFailure } = require('./upstream-protocol-translation');

function tryLocalAttempt(candidate, build, accept, logSkip) {
  let built;
  try {
    built = build(candidate);
  } catch {
    built = null;
  }
  if (!built) {
    logSkip(candidate, 'request_rewrite_failed');
    return false;
  }
  if (built.assessment.compatibility.status !== 'compatible') {
    logSkip(candidate, `fallback_${built.assessment.compatibility.status}`, built.assessment);
    return false;
  }
  accept(candidate, built.assessment);
  built.dispatch();
  return true;
}

function createFallbackDispatch({ req, res, provider, origin, cancellation, span, requestId }, {
  assessCandidate, logRequest, otel, failBrokerAuth, getProviderAdapter,
}, translation, { accept, logSkip, continueAfterFailure }) {
  let cancellationFinalized = false;
  const finalizeCancellation = () => {
    if (cancellationFinalized || cancellation.finalized) return;
    cancellationFinalized = true;
    cancellation.cancel();
    if (cancellation.responseStarted) otel.endSpan(span, 0);
  };
  const responseClosed = () => res.headersSent || res.destroyed || res.writableEnded;

  return (candidate) => {
    if (candidate.provider === provider || candidate.provider === origin.provider) {
      const build = candidate.provider === provider
        ? translation.buildSameProviderAttempt : translation.buildOriginAttempt;
      return tryLocalAttempt(candidate, build, accept, logSkip);
    }

    // Asynchronous target transforms finish before accepting a
    // cross-provider candidate; failed builds continue in chain order.
    let crossAssessment = null;
    translation.buildCrossProviderAttempt(candidate, ({ upstreamPath, targetHost, targetScheme }) => {
      crossAssessment = assessCandidate(candidate, upstreamPath, targetHost, targetScheme);
      return crossAssessment.compatibility;
    }).then((built) => {
      if (cancellation.cancelled || responseClosed()) {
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
      accept(candidate, crossAssessment);
      translation.dispatchCrossProviderAttempt(built, candidate);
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
      if (responseClosed()) {
        finalizeCancellation();
        return;
      }
      continueAfterFailure();
    });
    return true;
  };
}

module.exports = { createFallbackDispatch };
