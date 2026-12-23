'use strict';

const { getFallbackReason } = require('./model-fallback-chain');
const { retryDeprecatedHeader } = require('./upstream-retry/deprecated-header');
const { retryBlockedEndpoint, rewriteBlockedEndpoint } = require('./upstream-retry/endpoint-blocked');
const { retryModelNotSupported, logModelUnavailable } = require('./upstream-retry/model-not-supported');

/**
 * Forward a fully buffered upstream (error) response to the client, emitting
 * the same completion/auth/error diagnostics as the streaming path.
 */
function sendBufferedUpstreamResponse(proxyRes, responseBody, {
  completionCtx, authErrCtx, initiatorSent, billingInfo, res, span, requestId,
  logRequestCompletion, logUpstreamAuthError, logUpstreamErrorResponse, otel,
  requestModel = null, requestTools = null, providerErrorBody,
}) {
  logRequestCompletion(proxyRes.statusCode, responseBody.length, initiatorSent, billingInfo, completionCtx);
  logUpstreamAuthError(proxyRes.statusCode, { ...authErrCtx, responseBody });
  if (typeof logUpstreamErrorResponse === 'function') {
    logUpstreamErrorResponse(proxyRes.statusCode, {
      ...authErrCtx,
      requestModel,
      requestTools,
      transformed: providerErrorBody !== undefined,
      responseHeaders: proxyRes.headers,
      responseBody,
      responseBodyBytes: responseBody.length,
      responseBodyTruncated: false,
      ...(providerErrorBody !== undefined ? { providerErrorBody } : {}),
    });
  }

  const resHeaders = {
    ...proxyRes.headers,
    'x-request-id': requestId,
    'content-length': String(responseBody.length),
  };
  delete resHeaders['transfer-encoding'];
  authErrCtx?.req?.awfRouting?.onUpstreamResponseHeaders?.(proxyRes.headers);
  res.awfUpstreamResponse = true;
  res.writeHead(proxyRes.statusCode, resHeaders);
  res.end(responseBody);
  otel.endSpan(span, proxyRes.statusCode);
}

/**
 * Handle a buffered fallback-eligible (5xx / 404) upstream response: switch to
 * the next model in the ordered fallback chain when the failure is
 * model-specific, otherwise forward the response unchanged.
 *
 * @returns {boolean} true when a fallback request was dispatched.
 */
function handleFallbackEligibleResponse(proxyRes, responseBody, ctx) {
  const { inspectionBody = responseBody } = ctx;
  const reason = getFallbackReason(proxyRes.statusCode, inspectionBody);
  if (reason && typeof ctx.onModelFallback === 'function' &&
      ctx.onModelFallback({
        statusCode: proxyRes.statusCode,
        reason,
        abandon: () => sendBufferedUpstreamResponse(proxyRes, responseBody, ctx),
      })) {
    return true;
  }
  sendBufferedUpstreamResponse(proxyRes, responseBody, ctx);
  return false;
}

function handle400WithRetry(proxyRes, requestHeaders, responseBody, options) {
  if (retryDeprecatedHeader(requestHeaders, responseBody, options)) return true;

  const { onModelFallback, inspectionBody = responseBody } = options;
  const { retried, endpointBlocked, compatibilityError } = inspectionBody
    ? retryBlockedEndpoint(inspectionBody, options)
    : {};
  if (retried) return true;

  // Prefer a compatible replacement to repeatedly sending a model the
  // provider has already rejected. Without catalogue evidence or an explicit
  // chain, retain the bounded transient retry below.
  if (typeof onModelFallback === 'function') {
    const reason = getFallbackReason(proxyRes.statusCode, inspectionBody);
    const abandon = () => endpointBlocked ? handle400WithRetry(proxyRes, requestHeaders, responseBody, {
      ...options, hasRetried: true, onModelEndpointBlockedRetry: null, onWireApiEndpointRetry: null,
      onModelFallback: null, onModelNotSupportedRetry: null, endpointCompatibilityError: compatibilityError,
    }) : sendBufferedUpstreamResponse(proxyRes, responseBody, options);
    if (reason && onModelFallback({
      statusCode: proxyRes.statusCode,
      reason: endpointBlocked ? 'model_endpoint_incompatible' : reason,
      abandon,
    })) return true;
  }

  if (!endpointBlocked && retryModelNotSupported(responseBody, options)) return true;

  const result = endpointBlocked
    ? rewriteBlockedEndpoint(proxyRes, responseBody, compatibilityError, options)
    : { proxyRes, responseBody };
  logModelUnavailable(result.proxyRes, result.responseBody, options);
  sendBufferedUpstreamResponse(result.proxyRes, result.responseBody, {
    ...options, providerErrorBody: result.providerErrorBody,
  });
  return false;
}

module.exports = {
  handle400WithRetry,
  handleFallbackEligibleResponse,
  sendBufferedUpstreamResponse,
};
