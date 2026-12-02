'use strict';

const { createFallbackRetryHandlers } = require('./upstream-fallback');
const { protectUpstreamResponse } = require('./credential-protection');
const { createDispatchRetryHandlers } = require('./upstream-dispatch-retry');

function handleDispatchUpstreamResponse(proxyRes, {
  body, targetHost, upstreamPath, req, res, provider, requestId, startTime, span, requestBytes,
  requestSigner, hasRetried, modelNotSupportedRetryCount, targetScheme, codexCompatibility,
  wireApiCompatibility, wireApiSourceBody, wireApiEndpointRetryAttempted,
  attemptedModels, fallbackOrigin, protocolTranslation, requestHeaders, outboundHeaders,
  cancellation, budgetAttempt, recovery,
}, {
  metrics, otel, getProviderAdapter, handleRequestError, handleUpstreamResponse,
  sleep, sendUpstreamRequest, logRequest,
}) {
  if (req.awfTrustedService && proxyRes.statusCode >= 300 && proxyRes.statusCode < 400) {
    proxyRes.on('error', () => {});
    cancellation.finalized = true;
    cancellation.cancel();
    proxyRes.destroy();
    metrics.gaugeDec('active_requests', { provider });
    otel.endSpan(span, 502);
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'trusted_service_redirect', message: 'Trusted service redirects are not allowed' } }));
    return;
  }
  const adapter = getProviderAdapter?.(provider);
  if (adapter?.renewableAuth) {
    if (proxyRes.statusCode >= 200 && proxyRes.statusCode < 300) adapter.recordAuthReadiness?.(true);
    else if (proxyRes.statusCode === 401 || proxyRes.statusCode === 403) adapter.recordAuthReadiness?.(false);
  }
  cancellation.responseStarted = true;
  const retryContext = {
    body, targetHost, upstreamPath, req, res, provider, requestId, startTime, span, requestBytes, requestSigner,
    hasRetried, modelNotSupportedRetryCount, targetScheme, codexCompatibility,
    wireApiCompatibility, wireApiSourceBody, wireApiEndpointRetryAttempted,
    attemptedModels, fallbackOrigin, protocolTranslation,
  };
  const fallbackRetryHandlers = createFallbackRetryHandlers({
    ...retryContext, ...recovery, requestHeaders, cancellation, sendUpstreamRequest, logRequest,
  });
  let protectedResponse;
  try {
    protectedResponse = protectUpstreamResponse(proxyRes, req);
  } catch (error) {
    proxyRes.destroy();
    budgetAttempt.settleMissing();
    otel.endSpanError(span, error, 502);
    handleRequestError(error, {
      res, requestId, provider, req, targetHost, startTime,
      statusCode: 502, clientMessage: 'Upstream response could not be safely inspected',
    });
    return;
  }
  handleUpstreamResponse(protectedResponse, outboundHeaders, {
    body, res, provider, requestId, req, targetHost, targetScheme, upstreamPath, startTime, span, requestBytes,
    hasRetried,
    modelNotSupportedRetryCount,
    codexCompatibility,
    wireApiCompatibility,
    wireApiSourceBody,
    wireApiEndpointRetryAttempted,
    protocolTranslation,
    onModelFallback: recovery.onModelFallback,
    ...createDispatchRetryHandlers({ ...retryContext, requestHeaders, cancellation }, {
      sleep, sendUpstreamRequest,
    }),
    onWireApiEndpointRetry: fallbackRetryHandlers.onWireApiEndpointRetry,
    onModelEndpointBlockedRetry: fallbackRetryHandlers.onModelEndpointBlockedRetry,
  });
}

module.exports = { handleDispatchUpstreamResponse };
