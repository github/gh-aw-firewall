'use strict';

function retryBlockedEndpoint(responseBody, {
  provider, requestId, parseModelEndpointBlockedFromBody, onWireApiEndpointRetry,
  onModelEndpointBlockedRetry, endpointCompatibilityError = null,
  res, authErrCtx, logRequest, sanitizeForLog,
}) {
  const endpointBlocked = provider === 'copilot' && parseModelEndpointBlockedFromBody(responseBody);
  let compatibilityError = endpointCompatibilityError;
  if (endpointBlocked && typeof onWireApiEndpointRetry === 'function') {
    try {
      if (onWireApiEndpointRetry()) return { retried: true };
    } catch (err) {
      compatibilityError = err?.code === 'unsupported_wire_api_feature' ? err : {
        code: 'unsupported_wire_api_feature',
        message: 'Cannot translate this Copilot request to the alternate wire API. Check the request fields, ' +
          'or choose a model supporting the requested endpoint. AWF will not drop request features.',
      };
    }
  }

  // A permanent endpoint restriction may still allow the next ranked alias candidate.
  if (endpointBlocked && onModelEndpointBlockedRetry && !res.headersSent) {
    const { req } = authErrCtx;
    logRequest('warn', 'model_endpoint_blocked_fallback', {
      request_id: requestId,
      provider,
      path: sanitizeForLog(req.url),
      message: 'Copilot returned 400 endpoint-not-accessible; falling back to next alias candidate',
    });
    if (onModelEndpointBlockedRetry()) return { retried: true };
  }
  return { retried: false, endpointBlocked, compatibilityError };
}

// Keep the original rejection for upstream-errors, but attribute the replacement to AWF.
function rewriteBlockedEndpoint(proxyRes, responseBody, compatibilityError, { authErrCtx, requestModel }) {
  const code = compatibilityError?.code || 'model_endpoint_incompatible';
  const req = authErrCtx?.req;
  if (req?.awfRouting) req.awfRouting.localError = { code, type: 'invalid_request_error' };
  return {
    providerErrorBody: { responseBody, contentEncoding: proxyRes.headers?.['content-encoding'] },
    proxyRes: { statusCode: 400, headers: { 'content-type': 'application/json' } },
    responseBody: Buffer.from(JSON.stringify({
      error: {
        code,
        type: 'invalid_request_error',
        message: compatibilityError?.message ||
          `Copilot model "${requestModel || '(unknown)'}" is unavailable on the selected wire API. ` +
          'Choose a model supporting the requested endpoint and request features, or configure an explicit ' +
          'model alias/fallback policy. AWF will not drop request features or silently select another model.',
      },
    })),
  };
}

module.exports = { retryBlockedEndpoint, rewriteBlockedEndpoint };
