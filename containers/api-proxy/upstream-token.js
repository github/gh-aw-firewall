'use strict';

const { computeTokenBudgetUsage } = require('./token-budget-log');
const { getPricingEndpoint, DECISIONS_PATH } = require('./proxy-utils');
const { getReasoningScope } = require('./model-reasoning');
const { extractRequestModel } = require('./upstream-error-logging');
const { requestOutputCap, recordOutputUsage } = require('./guards/output-token-steering');

function setupTokenTracking(proxyRes, body, {
  requestId, provider, req, res, targetHost, targetScheme = 'https', upstreamPath, startTime, billingInfo,
  initiatorSent, span, isStreaming,
  trackTokenUsage, sanitizeForLog, metrics, otel, logRequest, wireApiCompatibility,
}) {
  const purpose = req.awfRequestContext?.purpose;
  const attempt = req.awfEnclaveModelBudgetAttempt;
  // Only token-limited attempts have a rewritten request body.
  const jsonBudget = !isStreaming && attempt?.body ? attempt : null;
  const steering = req.awfSteering;
  const requestedEndpoint = wireApiCompatibility?.requestedEndpoint || null;
  const upstreamEndpoint = wireApiCompatibility?.upstreamEndpoint || null;
  const endpoint = getPricingEndpoint(upstreamEndpoint || upstreamPath || requestedEndpoint || req.url);
  const githubCopilotBackend = provider === 'copilot' && targetHost
    ? getReasoningScope(provider, targetHost, targetScheme).deployment === undefined
    : undefined;
  const automaticDecision = purpose === 'routing_classification' &&
    ((provider === 'copilot' && githubCopilotBackend && endpoint !== undefined) ||
      (provider === 'openai' && endpoint === 'decisions'));
  const requestModel = extractRequestModel(body);
  const canonicalDecision = provider === 'openai' && purpose === 'routing_classification' && endpoint === 'decisions';
  const nonOpenAiUpstreamPath = provider !== 'openai' && automaticDecision && upstreamPath;
  trackTokenUsage(proxyRes, {
    requestId, provider, path: canonicalDecision ? DECISIONS_PATH : sanitizeForLog(nonOpenAiUpstreamPath || req.url),
    pathSource: canonicalDecision ? 'canonical_endpoint' : nonOpenAiUpstreamPath ? undefined : 'logical_request',
    res, startTime, metrics, billingInfo, initiatorSent, requestModel, automaticDecision, purpose, steering,
    ...(purpose !== 'routing_classification' && req.awfOutputSteeringConversation ? {
      onOutputResponse: (output, finish, responseId) => recordOutputUsage(
        req.awfOutputSteeringConversation, requestOutputCap(body), output, finish, responseId),
    } : {}),
    isDecisionEndpoint: endpoint === 'decisions',
    caller: req.awfCaller || null,
    ...(requestedEndpoint ? { requestedEndpoint, upstreamEndpoint } : {}),
    ...(req.awfModelFallback ? { modelFallback: req.awfModelFallback } : {}),
    ...(req.awfRouting ? {
      onSseData: req.awfRouting.onSseData,
      onSseInspectionStart: req.awfRouting.onSseInspectionStart,
      onSseInspectionComplete: req.awfRouting.onSseInspectionComplete,
    } : {}),
    jsonBudget,
    onUsage: (normalizedUsage, model) => {
      if (!jsonBudget) attempt?.settle(normalizedUsage);
      otel.setTokenAttributes(span, { provider, model, normalizedUsage, streaming: isStreaming });
      const budgetResult = computeTokenBudgetUsage({
        logRequest, requestId, provider, purpose, catalogue: req.awfCatalogue,
        runtimeCatalog: req.awfRuntimePricing, endpoint, upstreamPath,
        githubCopilotBackend, baseline: req.awfBaseline,
      }, normalizedUsage, model);
      otel.setBudgetAttributes(span, budgetResult);
      return budgetResult;
    },
    onUsageMissing: () => { if (!jsonBudget) attempt?.settleMissing(); },
    onSpanEnd: (statusCode) => {
      otel.endSpan(span, statusCode);
    },
  });
}

module.exports = {
  setupTokenTracking,
};
