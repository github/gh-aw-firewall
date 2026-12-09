'use strict';

const {
  protocolForPath,
  getRequiredResponseFeatures,
} = require('./cross-provider-fallback');
const {
  getRequestModel,
  rewriteRequestModel,
  toAttempt,
} = require('./model-fallback-chain');
const { carryForwardCodexCompatibility } = require('./codex-compat');
const { assessRequestCompatibility } = require('./protocol-compatibility/assessment');
const { getRequestReasoning } = require('./model-reasoning');
const { createWireApiEndpointRetry, rebuildCopilotWireApiFallback } = require('./upstream-fallback-wire-api');
const { selectModelEndpointFallback } = require('./upstream-fallback-selection');
const {
  carryForwardWireApiCompatibility,
  endpointForPath,
  replaceUpstreamEndpoint,
  translateCopilotWireApi,
} = require('./wire-api-compat');

const ASSESSMENT_PROTOCOLS = Object.freeze({
  chat: 'chat_completions', responses: 'responses', messages: 'anthropic_messages',
});

function createFallbackAssessment({ origin, req, targetHost = origin.targetHost, targetScheme = origin.targetScheme }) {
  const requiredResponseFeatures = getRequiredResponseFeatures(origin.sourceBody, origin.protocol);
  return (candidate, path, host = targetHost, scheme = targetScheme, sourceBody = origin.sourceBody) => {
    const nativePassthrough = ['gemini', 'vertex'].includes(origin.provider) &&
      candidate.provider === origin.provider && host === origin.targetHost && scheme === origin.targetScheme &&
      getRequestModel(origin.body, origin.upstreamPath)?.location === 'path' &&
      /\/models\/[^/:?]+:(?:generateContent|streamGenerateContent)(?:\?|$)/.test(origin.upstreamPath) &&
      rewriteRequestModel({ body: origin.body, upstreamPath: origin.upstreamPath }, 'path', candidate.model)
        ?.upstreamPath === path;
    const reasoning = path && typeof candidate.model === 'string'
      ? getRequestReasoning(candidate.model, candidate.provider, req.awfRuntimePricing, req, {
        targetHost: host, targetScheme: scheme,
      }) : null;
    return {
      compatibility: assessRequestCompatibility({
        body: sourceBody,
        source: ASSESSMENT_PROTOCOLS[origin.protocol] || null,
        target: ASSESSMENT_PROTOCOLS[protocolForPath(path)] || null,
        candidate: { provider: candidate.provider, model: candidate.model },
        pins: { eligibilityRevision: req.awfEligibility?.revision, catalogueRevision: req.awfCatalogue?.revision },
        reasoning, requiredResponseFeatures, nativePassthrough,
      }),
      reasoning,
    };
  };
}

function createFallbackDecisionObserver({ req, origin }) {
  return (candidate, outcome, assessment) => {
    if (typeof req.awfObserveModelDecision !== 'function') return;
    try {
      req.awfObserveModelDecision({
        provider: candidate.provider, model: outcome === 'exhausted' ? null : candidate.model,
        endpoint: origin.endpoint, originProvider: origin.provider, originModel: origin.model,
        outcome, compatibility: assessment.compatibility,
        reason: outcome === 'exhausted' ? 'fallback_exhausted'
          : `fallback_${assessment.compatibility.status}`,
        eligibilityRevision: req.awfEligibility?.revision, catalogueRevision: req.awfCatalogue?.revision,
        reasoning: assessment.reasoning,
      });
    } catch {
      // Optional diagnostics cannot affect inference admission.
    }
  };
}

function createFallbackRetryHandlers(retryContext) {
  const {
    targetHost, req, res, provider, requestId, startTime, span, requestSigner, hasRetried,
    modelNotSupportedRetryCount, targetScheme, codexCompatibility, wireApiCompatibility,
    wireApiSourceBody, wireApiEndpointRetryAttempted, attemptedModels, origin,
    protocolTranslation, observeDecision, sendUpstreamRequest, fallbackSource = 'none',
  } = retryContext;
  const onWireApiEndpointRetry = createWireApiEndpointRetry(retryContext);
  const onModelEndpointBlockedRetry = provider !== origin.provider || fallbackSource === 'explicit' ? null : () => {
    const selected = selectModelEndpointFallback(retryContext);
    if (!selected) return false;
    const { currentModel, nextModel, candidate, assessment, wireFallback, newBody, retryPath, retryHeaders } = selected;
    observeDecision(candidate, 'accepted', assessment);
    req.awfRouting?.onModelFallback?.({
      requested_model: req.awfRequestedModelSelector || currentModel,
      model: nextModel,
      provider,
      from_model: currentModel,
      reason: 'model_endpoint_incompatible',
    });
    sendUpstreamRequest(retryHeaders, {
      body: newBody, targetHost, upstreamPath: retryPath, req, res, provider, requestId, startTime, span,
      requestBytes: newBody.length, requestSigner,
      hasRetried,
      modelNotSupportedRetryCount,
      targetScheme,
      codexCompatibility: carryForwardCodexCompatibility(codexCompatibility),
      wireApiCompatibility: wireFallback
        ? wireFallback.wireApiCompatibility
        : carryForwardWireApiCompatibility(wireApiCompatibility),
      wireApiSourceBody: wireFallback?.wireApiSourceBody || wireApiSourceBody,
      wireApiEndpointRetryAttempted,
      attemptedModels: [
        ...(Array.isArray(attemptedModels) && attemptedModels.length > 0
          ? attemptedModels.map(a => toAttempt(a, provider))
          : [{ provider, model: currentModel }]),
        { provider, model: nextModel },
      ],
      fallbackOrigin: origin,
      protocolTranslation,
    });
    return true;
  };
  return { onWireApiEndpointRetry, onModelEndpointBlockedRetry };
}

module.exports = {
  createFallbackAssessment,
  createFallbackDecisionObserver,
  createFallbackRetryHandlers,
  rebuildCopilotWireApiFallback,
  carryForwardWireApiCompatibility,
  endpointForPath,
  replaceUpstreamEndpoint,
  translateCopilotWireApi,
};
