'use strict';

const { buildCopilotWireAuthDiagnostic } = require('./copilot-auth-diagnostics');

function createResponseDiagnostics(proxyRes, requestHeaders, {
  res, provider, requestId, req, targetHost, targetScheme, upstreamPath, startTime, span, requestBytes,
  wireApiCompatibility = null,
}, {
  billingInfo, initiatorSent, requestModel, requestTools,
  logRequestCompletion, logUpstreamAuthError, logUpstreamErrorResponse, otel,
}) {
  const authErrCtx = {
    requestId, provider, targetHost, req,
    copilotAuthDiagnostic: provider === 'copilot'
      ? buildCopilotWireAuthDiagnostic(req, requestHeaders, targetHost, upstreamPath) : undefined,
  };
  const completionCtx = {
    startTime, provider, req, upstreamPath, requestBytes, targetHost, targetScheme, requestId, wireApiCompatibility,
    copilotAuthDiagnostic: authErrCtx.copilotAuthDiagnostic,
  };

  function logCompletion(responseBytes) {
    logRequestCompletion(proxyRes.statusCode, responseBytes, initiatorSent, billingInfo, completionCtx);
  }

  function logError({ responseBody, responseBodyBytes, responseBodyTruncated, transformed }) {
    logUpstreamErrorResponse(proxyRes.statusCode, {
      ...authErrCtx, requestModel, requestTools, transformed, responseHeaders: proxyRes.headers,
      responseBody, responseBodyBytes, responseBodyTruncated,
    });
  }

  function logOversized(responseBody, responseBytes) {
    logCompletion(responseBytes);
    logUpstreamAuthError(proxyRes.statusCode, { ...authErrCtx, responseBody, responseBodyTruncated: true });
    logError({ responseBody, responseBodyBytes: responseBytes, responseBodyTruncated: true, transformed: false });
    otel.endSpan(span, proxyRes.statusCode);
  }

  return {
    logCompletion, logError, logOversized,
    logAuthError: () => logUpstreamAuthError(proxyRes.statusCode, authErrCtx),
    responseCtx: {
      completionCtx, authErrCtx, initiatorSent, billingInfo, res, span, requestId,
      logRequestCompletion, logUpstreamAuthError, logUpstreamErrorResponse, otel,
      requestModel, requestTools,
    },
  };
}

module.exports = { createResponseDiagnostics };
