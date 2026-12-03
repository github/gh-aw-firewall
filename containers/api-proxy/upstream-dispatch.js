'use strict';

const { rebuildBodyFramingHeaders, getRequestCancellation } = require('./upstream-request-utils');
const { createAttemptRecovery } = require('./upstream-attempt-recovery');
const { rejectInvalidModelRequest, rejectAttemptError, enforceCodexAttempt, rejectEnclaveBudgetAttempt } = require('./upstream-dispatch-guards');
const { signOutboundRequest, buildUpstreamRequestOptions } = require('./upstream-dispatch-transport');
const { handleDispatchUpstreamResponse } = require('./upstream-dispatch-response');
const { MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS } = require('./upstream-dispatch-retry');
const { logRequestShape, sanitizeForLog } = require('./logging');
const { buildRetiredModelError } = require('./guards/retired-model-guard');
const { redactCredentialError } = require('./credential-protection');
const { createInvocationModelBudget } = require('./enclave-model-budget');
const { applyRequestTraceHeaders } = require('./request-headers');

const invocationModelBudget = createInvocationModelBudget(
  process.env.AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET,
  { enforceInferenceEndpoints: process.env.AWF_ENCLAVE_AGENT_PROXY === '1' },
);

/**
 * Validate and budget each authenticated attempt, sign its final body, then
 * dispatch HTTP(S) transport and wire response/error callbacks to recovery.
 */
function createDispatchUpstreamRequest({
  https, http, proxyAgent, handleUpstreamResponse, sleep, otel, handleRequestError, metrics,
  logRequest = null, isFallbackModelPermitted = null, getFallbackModels,
  getProviderAdapter = null, modelBudget = invocationModelBudget,
  sendUpstreamRequest, failBrokerAuth,
}) {
  function dispatchUpstreamRequest(requestHeaders, {
    body, targetHost, upstreamPath, req, res, provider, requestId, startTime, span, requestBytes,
    requestSigner = null,
    hasRetried = false,
    modelNotSupportedRetryCount = 0,
    targetScheme = 'https',
    codexCompatibility = null,
    wireApiCompatibility = null,
    wireApiSourceBody = null,
    wireApiEndpointRetryAttempted = false,
    attemptedModels = null,
    fallbackOrigin = null,
    protocolTranslation = null,
  }) {
    const cancellation = getRequestCancellation(req, res);
    cancellation.responseStarted = false;
    cancellation.onCancel = () => {
      if (cancellation.finalized) return;
      cancellation.finalized = true;
      metrics.gaugeDec('active_requests', { provider });
      if (!cancellation.responseStarted) otel.endSpan(span, 0);
    };
    if (cancellation.cancelled) cancellation.onCancel();
    if (cancellation.cancelled) return;

    const recovery = createAttemptRecovery({
      body, targetHost, upstreamPath, req, res, provider, requestId, startTime, span, requestSigner,
      hasRetried, modelNotSupportedRetryCount, targetScheme, codexCompatibility,
      wireApiCompatibility, wireApiSourceBody, wireApiEndpointRetryAttempted,
      attemptedModels, fallbackOrigin, protocolTranslation, requestHeaders, cancellation,
    }, {
      getBody: () => body, getRequestHeaders: () => requestHeaders,
      getFallbackModels, getProviderAdapter, isFallbackModelPermitted,
      sendUpstreamRequest, failBrokerAuth, metrics, otel, logRequest,
    });

    const localFallback = !attemptedModels && req.awfLocalFallbackState ? req.awfLocalFallbackState : null;
    if (localFallback) {
      delete req.awfLocalFallbackState;
      const failLocalFallback = () => {
        if (cancellation.cancelled || res.headersSent) return;
        const duration = Date.now() - startTime;
        metrics.gaugeDec('active_requests', { provider });
        metrics.increment('requests_total', { provider, method: req.method, status_class: '4xx' });
        const isRetired = localFallback.reason === 'retired_model';
        const errorCode = isRetired ? 'retired_model' : 'model_recovery_exhausted';
        const errorBody = isRetired
          ? buildRetiredModelError({
            model: sanitizeForLog(localFallback.model),
            suggestion: localFallback.suggestion,
          })
          : {
            error: {
              message: `Model '${sanitizeForLog(localFallback.model)}' is unavailable and no compatible configured fallback model is available`,
              type: 'invalid_request_error',
              code: 'model_recovery_exhausted',
            },
          };
        logRequest?.('warn', isRetired ? 'retired_model' : 'model_fallback_exhausted', {
          request_id: requestId,
          provider,
          model: sanitizeForLog(localFallback.model),
          ...(localFallback.suggestion ? { suggestion: localFallback.suggestion } : {}),
          status: 400,
          duration_ms: duration,
        });
        otel.endSpan(span, 400);
        if (req.awfRouting) {
          req.awfRouting.localError = {
            code: errorCode,
            type: isRetired ? 'retired_model' : 'invalid_request_error',
          };
        }
        res.writeHead(400, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
        res.end(JSON.stringify(errorBody));
      };
      if (recovery.onModelFallback && recovery.onModelFallback({
        statusCode: null,
        reason: localFallback.reason,
        abandon: failLocalFallback,
      })) {
        return;
      }
      failLocalFallback();
      return;
    }

    try {
      const enforcedBody = enforceCodexAttempt(body, provider, upstreamPath, req, getProviderAdapter);
      if (enforcedBody !== body) {
        body = enforcedBody;
        requestHeaders = rebuildBodyFramingHeaders(requestHeaders, body.length);
        requestBytes = body.length;
      }
    } catch (err) {
      rejectAttemptError(err, { provider, req, res, requestId, startTime, span }, { metrics, otel, logRequest });
      return;
    }
    if (rejectInvalidModelRequest({
      body, provider, upstreamPath, req, res, targetHost, targetScheme, requestId, startTime, span,
    }, { metrics, otel, logRequest })) return;
    const budgetAttempt = modelBudget.beginAttempt({
      authorization: req.headers?.authorization,
      method: req.method,
      path: upstreamPath,
      body,
    });
    if (rejectEnclaveBudgetAttempt(budgetAttempt, {
      req, res, provider, requestId, span,
    }, { metrics, otel, logRequest })) return;
    cancellation.activeAttempt = budgetAttempt;
    if (cancellation.cancelled) {
      budgetAttempt.settleMissing();
      return;
    }
    if (budgetAttempt.body) {
      body = budgetAttempt.body;
      requestHeaders = rebuildBodyFramingHeaders(requestHeaders, body.length);
      requestBytes = body.length;
    }
    req.awfEnclaveModelBudgetAttempt = budgetAttempt;

    requestHeaders = { ...requestHeaders };
    applyRequestTraceHeaders(requestHeaders, {
      provider, targetHost, targetScheme, traceHeaders: otel.getRequestTraceHeaders?.(span),
    });

    const outboundHeaders = signOutboundRequest({
      requestSigner, requestHeaders, body, req, upstreamPath, targetHost, budgetAttempt,
      span, res, requestId, provider, startTime,
    }, { otel, handleRequestError, metrics });
    if (outboundHeaders === null) return;

    const { mod, options } = buildUpstreamRequestOptions({
      targetScheme, targetHost, upstreamPath, req, outboundHeaders, cancellation,
    }, { http, https, proxyAgent });

    let responded = false;
    logRequestShape(body, provider, requestId, 'upstream');
    const proxyReq = mod.request(options, (proxyRes) => {
      if (cancellation.cancelled) {
        proxyRes.destroy?.();
        return;
      }
      responded = true;
      handleDispatchUpstreamResponse(proxyRes, {
        body, targetHost, upstreamPath, req, res, provider, requestId, startTime, span, requestBytes,
        requestSigner, hasRetried, modelNotSupportedRetryCount, targetScheme, codexCompatibility,
        wireApiCompatibility, wireApiSourceBody, wireApiEndpointRetryAttempted,
        attemptedModels, fallbackOrigin, protocolTranslation, requestHeaders, outboundHeaders,
        cancellation, budgetAttempt, recovery,
      }, {
        metrics, otel, getProviderAdapter, handleRequestError, handleUpstreamResponse,
        sleep, sendUpstreamRequest, logRequest,
      });
    });

    proxyReq.on('error', (err) => {
      if (cancellation.cancelled) return;
      err = redactCredentialError(req, err);
      budgetAttempt.settleMissing();
      const failRequest = () => {
        otel.endSpanError(span, err, 502);
        handleRequestError(err, {
          res, requestId, provider, req, targetHost, startTime,
          statusCode: 502, clientMessage: 'Proxy error',
          extraMetrics: (duration) => {
            metrics.increment('requests_total', { provider, method: req.method, status_class: '5xx' });
            metrics.observe('request_duration_ms', duration, { provider });
          },
        });
      };
      // A connection error or timeout before any upstream response is treated
      // like a 5xx for the ordered fallback chain.
      if (!responded && recovery.onModelFallback && recovery.onModelFallback({ reason: 'upstream_connection_error', abandon: failRequest })) {
        return;
      }
      failRequest();
    });

    if (body.length > 0) proxyReq.write(body);
    proxyReq.end();
  }
  return dispatchUpstreamRequest;
}

module.exports = { createDispatchUpstreamRequest, MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS };
