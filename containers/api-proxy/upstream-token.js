'use strict';

const { computeTokenBudgetUsage } = require('./token-budget-log');
const { getPricingEndpoint } = require('./proxy-utils');
const { getReasoningScope } = require('./model-reasoning');
const { extractRequestModel } = require('./upstream-error-logging');

function setupTokenTracking(proxyRes, body, {
  requestId, provider, req, res, targetHost, targetScheme = 'https', upstreamPath, startTime, billingInfo,
  initiatorSent, span, isStreaming,
  trackTokenUsage, sanitizeForLog, metrics, otel, logRequest, wireApiCompatibility,
}) {
  const purpose = req.awfRequestContext?.purpose;
  const steering = req.awfSteering;
  const requestedEndpoint = wireApiCompatibility?.requestedEndpoint || null;
  const upstreamEndpoint = wireApiCompatibility?.upstreamEndpoint || null;
  const endpoint = getPricingEndpoint(upstreamEndpoint || upstreamPath || requestedEndpoint || req.url);
  const githubCopilotBackend = provider === 'copilot' && targetHost
    ? getReasoningScope(provider, targetHost, targetScheme).deployment === undefined
    : undefined;
  const preferDispatchedModel = purpose === 'routing_classification' &&
    ((provider === 'copilot' && githubCopilotBackend && endpoint !== undefined) ||
      (provider === 'openai' && endpoint === 'decisions'));
  const requestModel = extractRequestModel(body);
  trackTokenUsage(proxyRes, {
    requestId, provider, path: sanitizeForLog(preferDispatchedModel ? upstreamPath || req.url : req.url),
    res, startTime, metrics, billingInfo, initiatorSent, requestModel, preferDispatchedModel, purpose, steering,
    trackSystemOneRejection: preferDispatchedModel && endpoint === 'systemone',
    caller: req.awfCaller || null,
    ...(requestedEndpoint ? { requestedEndpoint, upstreamEndpoint } : {}),
    ...(req.awfModelFallback ? { modelFallback: req.awfModelFallback } : {}),
    ...(req.awfRouting ? {
      onSseData: req.awfRouting.onSseData,
      onSseInspectionStart: req.awfRouting.onSseInspectionStart,
      onSseInspectionComplete: req.awfRouting.onSseInspectionComplete,
    } : {}),
    onUsage: (normalizedUsage, model) => {
      req.awfEnclaveModelBudgetAttempt?.settle(normalizedUsage);
      otel.setTokenAttributes(span, { provider, model, normalizedUsage, streaming: isStreaming });
      const budgetResult = computeTokenBudgetUsage({
        logRequest, requestId, provider, purpose, catalogue: req.awfCatalogue,
        runtimeCatalog: req.awfRuntimePricing, endpoint, upstreamPath,
        githubCopilotBackend,
      }, normalizedUsage, model);
      otel.setBudgetAttributes(span, budgetResult);
      return budgetResult;
    },
    onUsageMissing: () => req.awfEnclaveModelBudgetAttempt?.settleMissing(),
    onSpanEnd: (statusCode) => {
      otel.endSpan(span, statusCode);
    },
  });
}

module.exports = {
  setupTokenTracking,
};
