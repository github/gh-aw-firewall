'use strict';

/**
 * AWF API Proxy — HTTP Proxy Core and shared exports.
 *
 * Security note: proxyRequest is the credential injection path. Any change here
 * should be reviewed carefully for header-injection and SSRF risks.
 */

const http = require('http');
const https = require('https');
const { HTTPS_PROXY, proxyAgent } = require('./http-client');
const { createBodyHandler, sleep, _setSleepForTests, _resetSleepForTests } = require('./body-handler');
const { generateRequestId, sanitizeForLog, logRequest, logRequestShape } = require('./logging');
const { isValidRequestId } = require('./request-headers');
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
const { getCurrentGuardChecks } = require('./proxy-guards');
const { pinRequestContext } = require('./proxy-request-context');
const { startRequestTelemetry, recordRequestFailure } = require('./proxy-request-telemetry');
const { getTransformErrorResponse } = require('./proxy-request-transform-error');
const { dispatchRequest } = require('./proxy-request-dispatch');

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
  const requestId = pinRequestContext(req, injectHeaders, provider, targetHost, targetScheme);
  const startTime = Date.now();

  const span = startRequestTelemetry({ req, res, provider, targetHost, requestId, otel });

  if (!req.url || !req.url.startsWith('/') || req.url.startsWith('//')) {
    recordRequestFailure({
      req, provider, requestId, startTime, span, otel, statusCode: 400,
      event: 'request_complete', details: { upstream_host: targetHost },
    });
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Bad Request', message: 'URL must be a relative path' }));
    return;
  }

  const upstreamPath = buildUpstreamPath(req.url, targetHost, basePath);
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
      const { statusCode, code, type, body: errorBody } = getTransformErrorResponse(err);
      recordRequestFailure({
        req, provider, requestId, startTime, span, otel, statusCode,
        event: 'request_transform_failed', details: { error_code: code },
      });
      if (req.awfRouting) {
        req.awfRouting.localError = { code, type };
      }
      res.writeHead(statusCode, { 'Content-Type': 'application/json', 'X-Request-ID': requestId });
      res.end(JSON.stringify(errorBody));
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
    if (!dispatchRequest({
      body, inboundBytes, req, res, provider, requestId, startTime, span, upstreamPath, targetHost, targetScheme,
      injectHeaders, requestSigner, codexCompatibility, wireApiCompatibility, wireApiSourceBody,
    }, sendUpstreamRequest)) {
      releaseSteering();
    }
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
