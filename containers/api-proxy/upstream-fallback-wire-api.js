'use strict';

const { parseBodyAsObject } = require('./body-utils');
const { applyBodyEffort } = require('./model-parameters');
const { getFallbackUpstreamEndpoint } = require('./cross-provider-fallback');
const { getRequestModel } = require('./model-fallback-chain');
const { rebuildBodyFramingHeaders } = require('./upstream-request-utils');
const { endpointForPath, replaceUpstreamEndpoint, translateCopilotWireApi } = require('./wire-api-compat');

function rebuildCopilotWireApiFallback(sourceBody, nextModel, req, upstreamPath, preserveEndpoint = false, effort = undefined) {
  const requestedEndpoint = endpointForPath(req?.url);
  const parsed = parseBodyAsObject(sourceBody);
  if (!requestedEndpoint || !parsed || typeof parsed.model !== 'string') return null;

  parsed.model = nextModel;
  if (effort !== undefined) {
    applyBodyEffort(parsed, requestedEndpoint, effort);
  }
  const nextSourceBody = Buffer.from(JSON.stringify(parsed), 'utf8');
  const plannedEndpoint = endpointForPath(getFallbackUpstreamEndpoint(
    'copilot', nextModel, req.url, preserveEndpoint, req.awfRuntimePricing,
  )) || requestedEndpoint;
  const translated = plannedEndpoint === requestedEndpoint ? null
    : translateCopilotWireApi(nextSourceBody, req.url, { upstreamEndpoint: plannedEndpoint });
  const compatibility = translated?.compatibility || {
    requestedEndpoint,
    upstreamEndpoint: requestedEndpoint,
    passthrough: true,
  };
  req.awfRouting?.onEndpointTranslation?.(compatibility);
  return {
    body: translated?.body || nextSourceBody,
    upstreamPath: replaceUpstreamEndpoint(
      upstreamPath,
      compatibility.upstreamEndpoint,
    ),
    wireApiCompatibility: compatibility,
    wireApiSourceBody: nextSourceBody,
  };
}

function createWireApiEndpointRetry(retryContext) {
  const {
    body, targetHost, upstreamPath, req, res, provider, requestId, startTime, span,
    requestSigner, hasRetried, modelNotSupportedRetryCount, targetScheme,
    codexCompatibility, wireApiSourceBody, wireApiEndpointRetryAttempted, attemptedModels,
    origin, protocolTranslation, requestHeaders, cancellation, assessCandidate, observeDecision,
    sendUpstreamRequest, onModelFallback, logRequest,
  } = retryContext;
  return () => {
    if (cancellation.cancelled) return false;
    if (provider !== 'copilot' || !wireApiSourceBody || wireApiEndpointRetryAttempted) return false;
    const requestedEndpoint = endpointForPath(req.url);
    const rejectedEndpoint = endpointForPath(upstreamPath);
    if (!requestedEndpoint || !rejectedEndpoint) return false;
    const alternateEndpoint = rejectedEndpoint === '/responses' ? '/chat/completions' : '/responses';
    const candidate = { provider, model: getRequestModel(body, upstreamPath)?.model };
    if (!candidate.model) return false;
    const assessment = assessCandidate(candidate, alternateEndpoint);
    if (assessment.compatibility.status !== 'compatible') {
      observeDecision(candidate, 'skipped', assessment);
      if (!onModelFallback && !(req.awfModelCandidates?.length > 1)) {
        observeDecision(candidate, 'exhausted', assessment);
      }
      throw new Error('Fallback request compatibility was not established');
    }
    let retryBody = wireApiSourceBody;
    let retryCompatibility = {
      requestedEndpoint,
      upstreamEndpoint: requestedEndpoint,
      passthrough: true,
    };
    if (alternateEndpoint !== requestedEndpoint) {
      const translated = translateCopilotWireApi(wireApiSourceBody, req.url, {
        upstreamEndpoint: alternateEndpoint,
      });
      if (!translated) return false;
      retryBody = translated.body;
      retryCompatibility = translated.compatibility;
    }
    req.awfRouting?.onEndpointTranslation?.(retryCompatibility);
    logRequest?.('warn', 'wire_api_endpoint_retry', {
      request_id: requestId,
      provider,
      rejected_endpoint: rejectedEndpoint,
      upstream_endpoint: alternateEndpoint,
      message: 'Copilot rejected the endpoint; retrying the same model on the other wire API',
    });
    const retryHeaders = rebuildBodyFramingHeaders(requestHeaders, retryBody.length);
    retryHeaders['accept-encoding'] = 'identity';
    observeDecision(candidate, 'accepted', assessment);
    sendUpstreamRequest(retryHeaders, {
      body: retryBody, targetHost,
      upstreamPath: replaceUpstreamEndpoint(upstreamPath, alternateEndpoint),
      req, res, provider, requestId, startTime, span,
      requestBytes: retryBody.length, requestSigner,
      hasRetried, modelNotSupportedRetryCount, targetScheme,
      codexCompatibility, wireApiCompatibility: retryCompatibility,
      wireApiSourceBody, wireApiEndpointRetryAttempted: true, attemptedModels,
      fallbackOrigin: { ...origin, wireApiEndpointRetryAttempted: true },
      protocolTranslation,
    });
    return true;
  };
}

module.exports = { createWireApiEndpointRetry, rebuildCopilotWireApiFallback };
