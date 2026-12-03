'use strict';

/**
 * AWF API Proxy — HTTP Proxy Core and shared exports.
 *
 * Security note: proxyRequest is the credential injection path. Any change here
 * should be reviewed carefully for header-injection and SSRF risks.
 */

const http = require('http');
const https = require('https');
const { getCatalogueLoader } = require('./catalogue-loader');
const { captureRuntimePricing } = require('./runtime-model-catalog');
const { pinRequestEligibility } = require('./model-eligibility');
const { HTTPS_PROXY, proxyAgent } = require('./http-client');
const { createBodyHandler, sleep, _setSleepForTests, _resetSleepForTests } = require('./body-handler');
const { generateRequestId, sanitizeForLog, logRequest, logRequestShape } = require('./logging');
const { isValidRequestId, buildRequestHeaders } = require('./request-headers');
const { createSendUpstreamRequest } = require('./upstream-http');
const metrics = require('./metrics');
const rateLimiter = require('./rate-limiter');
const { buildUpstreamPath, shouldStripHeader } = require('./proxy-utils');
const { injectSteeringMessage } = require('./body-transform');
const { handleRequestError } = require('./proxy-error-handler');
const {
  resetDeprecatedHeaderValuesForTests,
  parseDeprecatedHeaderFromBody,
  learnAndStripDeprecatedHeaderValue,
} = require('./deprecated-header-tracker');
const { extractBillingHeaders } = require('./billing-headers');
const { createUpstreamResponseHandlers } = require('./upstream-response');
const { replaceUpstreamEndpoint } = require('./wire-api-compat');
const { createRateLimitChecker } = require('./rate-limit');
const { createProxyWebSocket } = require('./websocket-proxy');
const {
  applyMaxRunsInvocation,
  getMaxRunsBlockState,
  getMaxRunsReflectState,
  resetMaxRunsGuardForTests,
  buildMaxRunsExceededError,
} = require('./guards/max-runs-guard');
const {
  getMaxCacheMissesBlockState,
  getMaxCacheMissesReflectState,
  resetMaxCacheMissesGuardForTests,
  buildMaxCacheMissesExceededError,
} = require('./guards/max-cache-misses-guard');
const {
  applyPermissionDenied,
  getPermissionDeniedBlockState,
  getPermissionDeniedReflectState,
  resetPermissionDeniedGuardForTests,
  buildPermissionDeniedLimitError,
} = require('./guards/max-permission-denied-guard');
const {
  getAndClearPendingTimeoutSteeringMessage,
  getTimeoutSteeringReflectState,
  resetTimeoutSteeringForTests,
} = require('./guards/timeout-steering');
const {
  getModelMultiplierCapBlockState,
  buildModelMultiplierCapError,
  resetMaxModelMultiplierGuardForTests,
} = require('./guards/max-model-multiplier-guard');
const {
  getAiCreditsReflectState,
  getAiCreditsBlockState,
  buildAiCreditsLimitError,
  checkModelPricing,
  resetAiCreditsGuardForTests,
} = require('./guards/ai-credits-guard');
const {
  getRetiredModelBlockState,
  buildRetiredModelError,
} = require('./guards/retired-model-guard');
const {
  getModelPolicyBlockState,
  buildModelPolicyError,
} = require('./guards/model-policy-guard');
const { enforceGuards, getCurrentGuardChecks } = require('./proxy-guards');
const { isGithubCopilotCatalogTarget } = require('./providers/copilot-auth');
const { TRUSTED_SERVICE } = require('./trusted-service');
const { rememberInjectedCredentials } = require('./credential-protection');

// ── Optional token tracker (graceful degradation when not bundled) ────────────
let trackTokenUsage;
let trackWebSocketTokenUsage;
try {
  ({ trackTokenUsage, trackWebSocketTokenUsage } = require('./token-tracker'));
} catch (err) {
  if (err && err.code === 'MODULE_NOT_FOUND') {
    trackTokenUsage = () => {};
    trackWebSocketTokenUsage = () => {};
  } else {
    throw err;
  }
}

// ── Optional OTEL tracing (graceful degradation when not bundled) ─────────────
let otel;
try {
  otel = require('./otel');
} catch (err) {
  if (err && err.code === 'MODULE_NOT_FOUND') {
    // No-op shims so callers need no guard checks
    const noop = () => {};
    const noopSpan = { setAttribute: noop, setAttributes: noop, addEvent: noop, setStatus: noop, recordException: noop, end: noop };
    otel = {
      startRequestSpan:  () => noopSpan,
      setTokenAttributes: noop,
      setBudgetAttributes: noop,
      endSpan:           noop,
      endSpanError:      noop,
      shutdown:          () => Promise.resolve(),
      isEnabled:         () => false,
    };
  } else {
    throw err;
  }
}

// ── Module-level constants ────────────────────────────────────────────────────

/** Shared RateLimiter instance. */
const limiter = rateLimiter.create();

function getUrlPathForSpan(requestUrl) {
  if (typeof requestUrl !== 'string' || !requestUrl) return '/';
  try {
    return new URL(requestUrl, 'http://localhost').pathname || '/';
  } catch {
    return '/';
  }
}

// ── Utility ───────────────────────────────────────────────────────────────────

const { collectRequestBody, transformRequestBody } = createBodyHandler({ handleRequestError, otel });

const checkRateLimit = createRateLimitChecker({
  limiter,
  metrics,
  logRequest,
  generateRequestId,
  isValidRequestId,
});

const proxyWebSocket = createProxyWebSocket({
  limiter,
  HTTPS_PROXY,
  metrics,
  logRequest,
  sanitizeForLog,
  generateRequestId,
  buildUpstreamPath,
  shouldStripHeader,
  isValidRequestId,
  getMaxRunsBlockState,
  buildMaxRunsExceededError,
  getMaxCacheMissesBlockState,
  buildMaxCacheMissesExceededError,
  getPermissionDeniedBlockState,
  buildPermissionDeniedLimitError,
  getAiCreditsBlockState,
  buildAiCreditsLimitError,
  getModelMultiplierCapBlockState,
  buildModelMultiplierCapError,
  getRetiredModelBlockState,
  buildRetiredModelError,
  checkModelPricing,
  getModelPolicyBlockState,
  buildModelPolicyError,
  trackWebSocketTokenUsage,
});

// ── Proxy helpers ─────────────────────────────────────────────────────────────

const { handleUpstreamResponse } = createUpstreamResponseHandlers({
  metrics,
  logRequest,
  sanitizeForLog,
  otel,
  handleRequestError,
  trackTokenUsage,
  applyMaxRunsInvocation,
  applyPermissionDenied,
  extractBillingHeaders,
  parseDeprecatedHeaderFromBody,
  learnAndStripDeprecatedHeaderValue,
});

/**
 * Provider adapter lookup used by cross-provider ordered fallback. Configured
 * by server.js once the adapters are registered.
 */
let fallbackProviderLookup = null;

/**
 * Register the provider adapters that cross-provider fallback attempts may use.
 *
 * @param {{ getAdapter: (provider: string) => object|null|undefined }} options
 */
function configureFallbackProviders({ getAdapter } = {}) {
  fallbackProviderLookup = typeof getAdapter === 'function' ? getAdapter : null;
}

const sendUpstreamRequest = createSendUpstreamRequest({
  https,
  http,
  proxyAgent,
  handleUpstreamResponse,
  sleep,
  otel,
  handleRequestError,
  metrics,
  logRequest,
  // A fallback model must pass the same guards (model policy, retired models,
  // multiplier cap, budgets) as the originally requested model.
  isFallbackModelPermitted: (model, provider, req) =>
    getCurrentGuardChecks(model, provider, {
      catalogue: req.awfCatalogue, runtimeCatalog: req.awfRuntimePricing,
    }).every(guard => !guard.isBlocked(guard.block)),
  getProviderAdapter: (provider) => (fallbackProviderLookup ? fallbackProviderLookup(provider) || null : null),
});

// ── Core proxy: HTTP ──────────────────────────────────────────────────────────

/**
 * Forward a request to the target API, injecting auth headers and routing through Squid.
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {string} targetHost - Upstream hostname
 * @param {object} injectHeaders - Auth headers to inject
 * @param {string} provider - Provider name for logging and metrics
 * @param {string} [basePath=''] - Optional base-path prefix
 * @param {((body: Buffer) => (Buffer | null | Promise<Buffer | null>)) | null} [bodyTransform=null]
 * @param {((request: object) => Record<string,string>) | null} [requestSigner=null]
 * @param {'http'|'https'} [targetScheme='https'] - Upstream scheme (see proxy-utils.js normalizeApiTarget)
 */
function proxyRequest(req, res, targetHost, injectHeaders, provider, basePath = '', bodyTransform = null, requestSigner = null, targetScheme = 'https') {
  rememberInjectedCredentials(req, injectHeaders);
  req.awfTrustedService = injectHeaders[TRUSTED_SERVICE] === true;
  pinRequestEligibility(req);
  req.awfModelCatalogAuthoritative = provider === 'copilot' && isGithubCopilotCatalogTarget(targetHost);
  if (!Object.hasOwn(req, 'awfCatalogue')) req.awfCatalogue = getCatalogueLoader().capture();
  if (!req.awfRuntimePricing) req.awfRuntimePricing = captureRuntimePricing();
  req.awfFallbackTarget = Object.freeze({ targetHost, targetScheme });
  req.awfOriginProvider = provider;
  const clientRequestId = req.headers['x-request-id'];
  const requestId = req.awfRouting?.requestId
    || (isValidRequestId(clientRequestId) ? clientRequestId : generateRequestId());
  if (req.awfRouting) req.awfRouting.requestId = requestId;
  const startTime = Date.now();

  // Start OTEL span (no-op when OTEL is not configured).
  const span = otel.startRequestSpan({
    provider,
    method:    req.method,
    path:      getUrlPathForSpan(req.url),
    requestId,
  });

  res.setHeader('X-Request-ID', requestId);
  metrics.gaugeInc('active_requests', { provider });

  logRequest('info', 'request_start', {
    request_id: requestId,
    provider,
    method: req.method,
    path: sanitizeForLog(req.url),
    upstream_host: targetHost,
  });

  if (!req.url || !req.url.startsWith('/') || req.url.startsWith('//')) {
    const duration = Date.now() - startTime;
    metrics.gaugeDec('active_requests', { provider });
    metrics.increment('requests_total', { provider, method: req.method, status_class: '4xx' });
    logRequest('warn', 'request_complete', {
      request_id: requestId,
      provider,
      method: req.method,
      path: sanitizeForLog(req.url),
      status: 400,
      duration_ms: duration,
      upstream_host: targetHost,
    });
    otel.endSpan(span, 400);
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad Request', message: 'URL must be a relative path' }));
    return;
  }

  let upstreamPath = buildUpstreamPath(req.url, targetHost, basePath);
  req.awfUpstreamPath = upstreamPath;

  // Step 1: collect body (enforces 10 MB limit; returns null if already rejected)
  collectRequestBody(req, provider, requestId, res, span, startTime, targetHost).then(async (rawBody) => {
    if (rawBody === null) return;
    logRequestShape(rawBody, provider, requestId, 'inbound');
    // A budget notice injected below is acknowledged by the upstream response
    // handler on a 2xx reply; any other outcome releases it on close, leaving
    // it pending for the next request.
    const releaseSteering = () => req.awfSteeringDelivery?.release();
    if (typeof res.once === 'function') res.once('close', releaseSteering);

    // Step 2: apply transform pipeline
    const inboundBytes = rawBody.length;
    let body;
    let codexCompatibility = null;
    let wireApiCompatibility = null;
    let wireApiSourceBody = null;
    let steering = null;
    try {
      ({ body, codexCompatibility, wireApiCompatibility, wireApiSourceBody, steering } =
        await transformRequestBody(rawBody, provider, req, requestId, bodyTransform));
    } catch (err) {
      releaseSteering();
      const statusCode = Number.isInteger(err && err.statusCode) ? err.statusCode : 400;
      const duration = Date.now() - startTime;
      metrics.gaugeDec('active_requests', { provider });
      metrics.increment('requests_total', { provider, method: req.method, status_class: `${Math.floor(statusCode / 100)}xx` });
      logRequest('warn', 'request_transform_failed', {
        request_id: requestId,
        provider,
        method: req.method,
        path: sanitizeForLog(req.url),
        status: statusCode,
        duration_ms: duration,
        error_code: err && err.code ? err.code : 'request_transform_failed',
      });
      otel.endSpan(span, statusCode);
      if (req.awfRouting) {
        req.awfRouting.localError = {
          code: err && err.code ? err.code : 'request_transform_failed',
          type: err && err.type ? err.type : 'invalid_request_error',
        };
      }
      res.writeHead(statusCode, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
      res.end(JSON.stringify({
        error: {
          message: err && err.message ? err.message : 'Request body transform failed',
          type: err && err.type ? err.type : 'invalid_request_error',
          code: err && err.code ? err.code : 'request_transform_failed',
          ...(typeof err?.retryable === 'boolean' ? { retryable: err.retryable } : {}),
        },
      }));
      return;
    }
    if (req.awfHostedWebAttemptTransform) {
      req.awfHostedWebAttemptTransforms = {
        ...req.awfHostedWebAttemptTransforms,
        [provider]: req.awfHostedWebAttemptTransform,
      };
    }
    if (steering) req.awfSteering = steering;
    // The client may have disconnected while the body was being transformed,
    // before the notice was claimed; such a request is never dispatched.
    if (res.destroyed && !res.writableFinished) releaseSteering();

    // Step 3: dispatch upstream
    if (wireApiCompatibility) {
      upstreamPath = replaceUpstreamEndpoint(upstreamPath, wireApiCompatibility.upstreamEndpoint);
    }
    const requestBytes = body.length;
    metrics.increment('request_bytes_total', { provider }, requestBytes);

    const headers = buildRequestHeaders(body, inboundBytes, req, {
      injectHeaders, provider, targetHost, requestId, codexCompatibility, wireApiCompatibility,
    });

    if (enforceGuards({ body, provider, req, res, requestId, startTime, span, inboundBytes, upstreamPath, targetHost, targetScheme })) {
      releaseSteering();
      return;
    }

    sendUpstreamRequest(headers, {
      body, targetHost, upstreamPath, req, res, provider, requestId, startTime, span, requestBytes, requestSigner,
      targetScheme, codexCompatibility, wireApiCompatibility, wireApiSourceBody,
    });
  });
}

module.exports = {
  configureFallbackProviders,
  isValidRequestId,
  checkRateLimit,
  collectRequestBody,
  transformRequestBody,
  proxyRequest,
  proxyWebSocket,
  extractBillingHeaders,
  limiter,
  proxyAgent,
  HTTPS_PROXY,
  getAiCreditsReflectState,
  getTimeoutSteeringReflectState,
  getMaxRunsReflectState,
  getMaxCacheMissesReflectState,
  getPermissionDeniedReflectState,
  resetAiCreditsGuardForTests,
  resetMaxRunsGuardForTests,
  resetMaxCacheMissesGuardForTests,
  resetPermissionDeniedGuardForTests,
  resetMaxModelMultiplierGuardForTests,
  resetTimeoutSteeringForTests,
  resetAnthropicDeprecatedBetaHeadersForTests: resetDeprecatedHeaderValuesForTests,
  getAndClearPendingTimeoutSteeringMessage,
  injectSteeringMessage,
  _setSleepForTests,
  _resetSleepForTests,
  handleRequestError,
};
