'use strict';

const zlib = require('zlib');
const { COPILOT_PLACEHOLDER_TOKEN } = require('./providers/copilot-byok');
const { isGithubCopilotCatalogTarget, stripBearerPrefix } = require('./providers/copilot-auth');
const { getDecisionProtocol } = require('./proxy-utils');
const { extractProviderErrorFields } = require('./provider-error-fields');
const { classifyCopilotAuthError } = require('./copilot-auth-diagnostics');

const DEFAULT_MAX_ERROR_RESPONSE_CAPTURE_BYTES = 64 * 1024;
const REDACTED = '[REDACTED]';
const COPILOT_PAT_UNSUPPORTED_PATTERN = /\bPersonal Access Tokens are not supported for this endpoint\b/i;
const OMITTED_RESPONSE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'api-key',
  'x-api-key',
  'x-goog-api-key',
]);
const SENSITIVE_FIELD_NAME = '(?:api[_-]?key|authorization|proxy-authorization|cookie|set-cookie|(?:access|refresh|id|identity|session)[_-]?token|token|(?:client[_-]?)?secret|password|credential|private[_-]?key)';
const REQUEST_ID_HEADER_PATTERNS = [
  /request-id$/i,
  /requestid$/i,
  /correlation-id$/i,
  /trace-id$/i,
];

function isCopilotPatUnsupportedBody(body) {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : body;
  return typeof text === 'string' && COPILOT_PAT_UNSUPPORTED_PATTERN.test(text);
}

// Paths that represent actual LLM inference calls (should count against maxRuns).
// Non-inference endpoints (e.g., GET /models) are excluded.
const INFERENCE_PATHS = [
  '/v1/chat/completions',
  '/chat/completions',
  '/v1/responses',
  '/responses',
  '/v1/decisions',
  '/decisions',
  '/providers/microsoft/v1/systemone',
  '/v1/messages',
];

// Gemini inference endpoints use method-style suffixes: :generateContent and
// :streamGenerateContent (POST /v1beta/models/<model>:generateContent, etc.)
const INFERENCE_SUFFIXES = [
  ':generateContent',
  ':streamGenerateContent',
];

function isInferenceRequest(method, url, { provider, targetHost, targetScheme } = {}) {
  if (typeof method !== 'string' || typeof url !== 'string') return false;
  if (method !== 'POST') return false;
  // Normalize as forwarding does, then strip trailing slashes before matching.
  let path;
  try {
    path = new URL(url, 'https://localhost').pathname.replace(/\/+$/, '');
  } catch {
    return false;
  }
  if (INFERENCE_PATHS.some((p) => path === p || path.endsWith(p))) return true;
  if (INFERENCE_SUFFIXES.some((s) => path.endsWith(s))) return true;
  return getDecisionProtocol(path) === 'systemone' && provider === 'copilot' &&
    targetScheme === 'https' && typeof targetHost === 'string' && targetHost !== '' &&
    isGithubCopilotCatalogTarget(`${targetScheme}://${targetHost}`);
}

function buildCopilotAuthErrorMessage(statusCode, env = process.env) {
  const baseMessage = `Upstream returned ${statusCode}`;
  const byokBaseUrl = (env.COPILOT_PROVIDER_BASE_URL || '').trim();
  const byokKey = stripBearerPrefix(env.COPILOT_PROVIDER_API_KEY);
  const hasByokBaseUrl = Boolean(byokBaseUrl);

  if (hasByokBaseUrl && byokKey === COPILOT_PLACEHOLDER_TOKEN) {
    return `${baseMessage} — COPILOT_PROVIDER_API_KEY is the AWF placeholder sentinel. ` +
      'This indicates an internal credential-isolation misconfiguration (real BYOK key not forwarded to api-proxy).';
  }

  if (hasByokBaseUrl && !byokKey) {
    return `${baseMessage} — BYOK provider request to COPILOT_PROVIDER_BASE_URL failed because COPILOT_PROVIDER_API_KEY is not set.`;
  }

  if (hasByokBaseUrl) {
    return `${baseMessage} — BYOK provider request to COPILOT_PROVIDER_BASE_URL failed. ` +
      'Verify COPILOT_PROVIDER_BASE_URL and COPILOT_PROVIDER_API_KEY.';
  }

  return `${baseMessage} — check that the API key is valid and correctly formatted`;
}

function createLogRequestCompletion({ metrics, logRequest, sanitizeForLog, applyMaxRunsInvocation }) {
  return function logRequestCompletion(statusCode, responseBytes, initiatorSent, billingInfo, {
    startTime, provider, req, upstreamPath, requestBytes, targetHost, targetScheme, requestId, wireApiCompatibility, copilotAuthDiagnostic,
  }) {
    const duration = Date.now() - startTime;
    const sc = metrics.statusClass(statusCode);
    metrics.gaugeDec('active_requests', { provider });
    metrics.increment('requests_total', { provider, method: req.method, status_class: sc });
    metrics.increment('response_bytes_total', { provider }, responseBytes);
    metrics.observe('request_duration_ms', duration, { provider });
    if (statusCode >= 200 && statusCode < 300 &&
        isInferenceRequest(req.method, upstreamPath || req.url, { provider, targetHost, targetScheme })) {
      applyMaxRunsInvocation();
    }
    const logFields = {
      request_id: requestId, provider, method: req.method,
      path: sanitizeForLog(req.url), status: statusCode,
      duration_ms: duration, request_bytes: requestBytes,
      response_bytes: responseBytes, upstream_host: targetHost,
    };
    if (wireApiCompatibility) {
      logFields.requested_endpoint = wireApiCompatibility.requestedEndpoint;
      logFields.upstream_endpoint = wireApiCompatibility.upstreamEndpoint;
    }
    if (initiatorSent) logFields.x_initiator = initiatorSent;
    if (billingInfo) logFields.billing = billingInfo;
    logRequest('info', 'request_complete', logFields);
    if (provider === 'copilot' && copilotAuthDiagnostic && statusCode >= 200 && statusCode < 300) {
      logRequest('info', 'copilot_auth_diagnostic', {
        ...copilotAuthDiagnostic, status: statusCode,
        error_class: 'none', body_capture: 'not_required', challenge: 'not_required',
      });
    }
  };
}

function coerceHeaderValue(value) {
  if (Array.isArray(value)) return value.map((v) => String(v)).join(', ');
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return String(value);
}

function sanitizeResponseHeaders(headers, sanitizeForLog) {
  const sanitized = {};
  const source = headers && typeof headers === 'object' ? headers : {};
  for (const [name, value] of Object.entries(source)) {
    const lower = name.toLowerCase();
    if (OMITTED_RESPONSE_HEADERS.has(lower)) continue;
    const safeValue = sanitizeForLog(coerceHeaderValue(value), 1024);
    sanitized[lower] = safeValue;
  }
  return sanitized;
}

function extractUpstreamRequestIds(sanitizedHeaders) {
  const ids = {};
  for (const [name, value] of Object.entries(sanitizedHeaders)) {
    if (!value) continue;
    if (REQUEST_ID_HEADER_PATTERNS.some((pattern) => pattern.test(name))) {
      ids[name] = value;
    }
  }
  return ids;
}

function redactSecretsInText(value) {
  if (typeof value !== 'string' || value.length === 0) return value || '';
  return value
    .replace(/\b(Bearer\s+)[^\s",]+/gi, `$1${REDACTED}`)
    .replace(new RegExp(`("${SENSITIVE_FIELD_NAME}"\\s*:\\s*")[^"]*"`, 'gi'), `$1${REDACTED}"`)
    .replace(new RegExp(`(${SENSITIVE_FIELD_NAME}\\s*[=:]\\s*)[^\\s,;]+`, 'gi'), `$1${REDACTED}`);
}

function resolveMaxErrorBodyBytes() {
  const raw = Number.parseInt(process.env.AWF_MAX_ERROR_RESPONSE_CAPTURE_BYTES, 10);
  if (Number.isFinite(raw) && raw > 0) return raw;
  return DEFAULT_MAX_ERROR_RESPONSE_CAPTURE_BYTES;
}

function captureResponseBody({
  responseBody,
  responseBodyBytes,
  responseBodyTruncated = false,
  contentEncoding = '',
}) {
  const maxBodyBytes = resolveMaxErrorBodyBytes();
  const rawBytes = Number.isFinite(responseBodyBytes) ? responseBodyBytes : (Buffer.isBuffer(responseBody) ? responseBody.length : 0);
  const sourceBody = Buffer.isBuffer(responseBody) ? responseBody : Buffer.alloc(0);
  const captureBytes = Math.min(sourceBody.length, maxBodyBytes);
  const capturedBody = sourceBody.subarray(0, captureBytes);
  const truncated = responseBodyTruncated || sourceBody.length > maxBodyBytes || rawBytes > maxBodyBytes;
  const contentEncodingValue = String(contentEncoding || '').toLowerCase();
  const compressed = !!contentEncodingValue && contentEncodingValue !== 'identity';
  let bodyValue = capturedBody.toString('utf8');
  let bodyOmitted = false;
  if (compressed) {
    try {
      const options = { maxOutputLength: maxBodyBytes };
      if (contentEncodingValue === 'gzip') bodyValue = zlib.gunzipSync(capturedBody, options).toString('utf8');
      else if (contentEncodingValue === 'deflate') bodyValue = zlib.inflateSync(capturedBody, options).toString('utf8');
      else if (contentEncodingValue === 'br') bodyValue = zlib.brotliDecompressSync(capturedBody, options).toString('utf8');
      else bodyOmitted = true;
    } catch {
      bodyOmitted = true;
    }
  }
  return { maxBodyBytes, rawBytes, captureBytes, truncated, compressed, bodyValue, bodyOmitted };
}

function formatResponseBodyLogFields(capture, sanitizeForLog) {
  const { maxBodyBytes, rawBytes, captureBytes, truncated, compressed, bodyValue, bodyOmitted } = capture;
  const redactedBody = redactSecretsInText(sanitizeForLog(bodyValue, maxBodyBytes * 4));
  return {
    response_body_content_encoding: bodyOmitted ? 'omitted' : 'utf8',
    response_body: bodyOmitted
      ? '[OMITTED: compressed response could not be safely inspected]'
      : truncated
      ? `${redactedBody}\n[TRUNCATED ${Math.max(rawBytes - captureBytes, 0)} BYTES]`
      : redactedBody,
    response_body_bytes: rawBytes,
    response_body_captured_bytes: captureBytes,
    response_body_truncated: truncated,
    response_compressed: compressed,
  };
}

function buildResponseBodyLogFields({ sanitizeForLog, ...body }) {
  return formatResponseBodyLogFields(captureResponseBody(body), sanitizeForLog);
}

/**
 * Parse the provider's error identifiers from a fully captured, decoded
 * response body. Content-Type is ignored because Copilot sends JSON error
 * envelopes as text/plain. Truncated or omitted captures yield nothing.
 */
function extractCapturedErrorFields(capture) {
  if (capture.truncated || capture.bodyOmitted) return {};
  try {
    return extractProviderErrorFields(JSON.parse(capture.bodyValue));
  } catch {
    return {};
  }
}

/**
 * Flatten a request tool-surface summary into log fields.  Only names and
 * counts are emitted, so no prompt or schema content can leak.
 */
function buildRequestToolLogFields(requestTools, sanitizeForLog) {
  if (!requestTools || typeof requestTools !== 'object') return {};
  const names = Array.isArray(requestTools.tool_names) ? requestTools.tool_names : [];
  return {
    request_tool_count: requestTools.tool_count,
    request_tool_names: names.map((name) => sanitizeForLog(String(name), 200)),
    request_unnamed_tool_count: requestTools.unnamed_tool_count,
  };
}

function createLogUpstreamErrorResponse({
  logRequest,
  sanitizeForLog,
  auditTrack = null,
}) {
  return function logUpstreamErrorResponse(statusCode, {
    requestId, provider, targetHost, req,
    responseHeaders, responseBody, responseBodyBytes,
    responseBodyTruncated = false,
    requestModel = null, requestTools = null, transformed = false,
    // Set when AWF replaced the provider's response: the provider's original
    // { responseBody, contentEncoding }, or null when there is none. Error
    // identifiers come only from it, never from AWF's replacement body.
    providerErrorBody,
    copilotAuthDiagnostic,
  }) {
    if (statusCode >= 200 && statusCode < 300) return;
    const safeHeaders = sanitizeResponseHeaders(responseHeaders, sanitizeForLog);
    const upstreamRequestIds = extractUpstreamRequestIds(safeHeaders);
    const contentType = safeHeaders['content-type'] || '';
    const isStreaming = contentType.includes('text/event-stream');
    const bodyCapture = captureResponseBody({
      responseBody,
      responseBodyBytes,
      responseBodyTruncated,
      contentEncoding: safeHeaders['content-encoding'],
    });
    const bodyFields = formatResponseBodyLogFields(bodyCapture, sanitizeForLog);
    const originalCapture = providerErrorBody === undefined ? bodyCapture
      : providerErrorBody ? captureResponseBody(providerErrorBody)
      : { bodyOmitted: true };
    if (provider === 'copilot' && copilotAuthDiagnostic && [400, 401, 403].includes(statusCode)) {
      logRequest('warn', 'copilot_auth_diagnostic', {
        ...copilotAuthDiagnostic,
        status: statusCode,
        ...classifyCopilotAuthError(originalCapture, responseHeaders),
      });
    }
    const fields = {
      request_id: requestId,
      provider,
      model: typeof requestModel === 'string' && requestModel.length > 0 ? sanitizeForLog(requestModel, 200) : undefined,
      method: req.method,
      endpoint: sanitizeForLog(req.url),
      status: statusCode,
      upstream_host: targetHost,
      upstream_request_ids: upstreamRequestIds,
      response_content_type: contentType,
      response_headers: safeHeaders,
      response_streaming: isStreaming,
      response_transformed: !!transformed,
      ...buildRequestToolLogFields(requestTools, sanitizeForLog),
      ...bodyFields,
      ...extractCapturedErrorFields(originalCapture),
    };
    if (provider === 'copilot' && statusCode >= 400 && statusCode < 500 &&
        !originalCapture.bodyOmitted && !originalCapture.truncated &&
        isCopilotPatUnsupportedBody(originalCapture.bodyValue)) {
      fields.reason_code = 'pat_unsupported';
      fields.message = 'Copilot rejected personal access token authentication for this endpoint. ' +
        'AWF forwards the configured credential; it does not convert a PAT into an OAuth or GitHub App token. ' +
        'Use an authentication method supported by the endpoint; changing the model will not fix this rejection.';
    }
    logRequest('warn', 'upstream_error_response', fields);
    if (typeof auditTrack === 'function') {
      auditTrack('UPSTREAM_ERROR_RESPONSE', fields);
    }
  };
}

function createLogUpstreamAuthError({
  logRequest,
  sanitizeForLog,
  applyPermissionDenied,
  parseModelNotSupportedFromBody,
}) {
  return function logUpstreamAuthError(statusCode, {
    requestId, provider, targetHost, req, responseBody, responseBodyTruncated = false,
  }) {
    const authErrorMessage = provider === 'copilot'
      ? buildCopilotAuthErrorMessage(statusCode)
      : `Upstream returned ${statusCode} — check that the API key is valid and correctly formatted`;

    if (statusCode === 401 || statusCode === 403) {
      applyPermissionDenied();
      logRequest('warn', 'upstream_auth_error', {
        request_id: requestId, provider, status: statusCode,
        upstream_host: targetHost, path: sanitizeForLog(req.url),
        message: authErrorMessage,
      });
    } else if (statusCode === 400) {
      // Suppress the generic auth-error message when a specific diagnostic
      // handles the response.
      if (responseBody && (
        (provider === 'copilot' && !responseBodyTruncated && isCopilotPatUnsupportedBody(responseBody)) ||
        parseModelNotSupportedFromBody(responseBody)
      )) return;
      logRequest('warn', 'upstream_auth_error', {
        request_id: requestId, provider, status: statusCode,
        upstream_host: targetHost, path: sanitizeForLog(req.url),
        message: authErrorMessage,
      });
    }
  };
}

module.exports = {
  createLogRequestCompletion,
  createLogUpstreamErrorResponse,
  createLogUpstreamAuthError,
  buildCopilotAuthErrorMessage,
  isInferenceRequest,
  _testing: {
    sanitizeResponseHeaders,
    extractUpstreamRequestIds,
    redactSecretsInText,
    buildResponseBodyLogFields,
    buildRequestToolLogFields,
  },
};
