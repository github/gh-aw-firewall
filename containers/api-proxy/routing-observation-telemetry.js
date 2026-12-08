'use strict';

const zlib = require('zlib');
const { stripRedundantProviderPrefix } = require('./model-utils');
const { extractProviderErrorFields } = require('./provider-error-fields');
const { callerRecordFields } = require('./caller-header');

const MAX_TELEMETRY_VALUE_LENGTH = 200;
const MAX_ERROR_INSPECTION_BYTES = 16_384;
const TELEMETRY_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function telemetryModel(value) {
  return typeof value === 'string' && value && !/[^A-Za-z0-9_.:/-]/.test(value)
    ? value.slice(0, MAX_TELEMETRY_VALUE_LENGTH) : null;
}

/** Normalize an inference path to the endpoint name /reflect advertises. */
function endpointFor(pathname) {
  if (/^\/(?:v1\/)?responses$/.test(pathname)) return '/responses';
  if (/^\/(?:v1\/)?chat\/completions$/.test(pathname)) return '/chat/completions';
  if (/^\/(?:v1\/)?messages$/.test(pathname)) return '/v1/messages';
  return null;
}

function selectedEndpointFor(selection, provider, effort) {
  if (typeof selection.endpoint === 'string') return selection.endpoint;
  if (provider === 'anthropic') return '/v1/messages';
  return effort === null ? '/chat/completions' : '/responses';
}

/**
 * Error identifiers for a failed request record. AWF's own rejection of the
 * attempt wins over anything observed in the response body, because the
 * provider never saw that attempt.
 */
function requestErrorFields(localError, upstreamFields) {
  const local = localError ? extractProviderErrorFields({ error: localError }) : {};
  const [source, fields] = local.error_code || local.error_type
    ? ['awf', local]
    : ['upstream', upstreamFields || {}];
  const result = {};
  if (fields.error_code) result.error_code = fields.error_code;
  if (fields.error_type) result.error_type = fields.error_type;
  if (Object.keys(result).length > 0) result.error_source = source;
  return result;
}

/**
 * Parse a bounded, decoded copy of an error body. Only gzip, deflate, and
 * Brotli are decoded, and decoding stops at MAX_ERROR_INSPECTION_BYTES.
 * Throws when the body cannot be decoded or parsed.
 */
function parseEncodedErrorBody(buffer, contentEncoding) {
  const encoding = typeof contentEncoding === 'string' ? contentEncoding.trim().toLowerCase() : '';
  const options = { maxOutputLength: MAX_ERROR_INSPECTION_BYTES };
  let decoded;
  if (encoding === 'gzip' || encoding === 'x-gzip') decoded = zlib.gunzipSync(buffer, options);
  else if (encoding === 'deflate') decoded = zlib.inflateSync(buffer, options);
  else if (encoding === 'br') decoded = zlib.brotliDecompressSync(buffer, options);
  else return null;
  return JSON.parse(decoded.toString('utf8'));
}

/** Keep the first set of provider error fields observed for a request. */
function rememberErrorFields(state, value) {
  if (state.errorFields) return;
  const fields = extractProviderErrorFields(value);
  if (fields.error_code || fields.error_type) state.errorFields = fields;
}

/** Extract the effort a request body asks for, in the shape of its endpoint. */
function requestedEffortFor(parsed, endpoint) {
  const effort = endpoint === '/v1/messages'
    ? parsed.output_config?.effort
    : (endpoint === '/responses' ? parsed.reasoning?.effort : parsed.reasoning_effort);
  return typeof effort === 'string' && effort ? effort : null;
}

function requestTelemetry(req, pathname, adapter, selection, body) {
  const bodyObserved = body !== undefined;
  let parsed;
  try {
    parsed = bodyObserved ? JSON.parse(body?.toString('utf8')) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
  const selectedProvider = selection.provider || 'copilot';
  const selectedEffort = Object.hasOwn(selection.choice, 'effort') ? selection.choice.effort : null;
  const selectedEndpoint = selectedEndpointFor(selection, selectedProvider, selectedEffort);
  const endpoint = endpointFor(pathname);
  const normalizedRequestedModel = stripRedundantProviderPrefix(parsed.model, adapter.name);
  const requestedModel = telemetryModel(normalizedRequestedModel);
  const normalizedRequestedEffort = requestedEffortFor(parsed, endpoint);
  const requestedEffort = TELEMETRY_EFFORTS.has(normalizedRequestedEffort) ? normalizedRequestedEffort : null;
  const deviations = [];
  const unavailable = bodyObserved ? [] : ['model', 'effort'];
  if (adapter.name !== selectedProvider) deviations.push('provider');
  if (bodyObserved && normalizedRequestedModel !== selection.wire_model) deviations.push('model');
  if (bodyObserved && normalizedRequestedEffort !== selectedEffort) deviations.push('effort');
  if (endpoint !== selectedEndpoint) deviations.push('endpoint');
  const routingDeviations = deviations.filter(deviation => deviation !== 'endpoint');
  return {
    stage: 'request',
    routed: routingDeviations.length > 0 ? 'deviated' : unavailable.length > 0 ? 'unobserved' : 'as_selected',
    deviations,
    unavailable,
    method: req.method,
    pathname,
    provider: adapter.name,
    requested_model: requestedModel,
    requested_effort: requestedEffort,
    selected_provider: selectedProvider,
    selected_model: selection.wire_model,
    selected_effort: selectedEffort,
    selected_endpoint: selectedEndpoint,
    requested_endpoint: endpoint,
    upstream_endpoint: endpoint,
    // Same attribution fields as the token record for this request_id.
    ...callerRecordFields(req.awfRequestContext?.purpose, req.awfCaller),
  };
}

module.exports = {
  MAX_ERROR_INSPECTION_BYTES,
  endpointFor,
  parseEncodedErrorBody,
  rememberErrorFields,
  requestErrorFields,
  requestTelemetry,
  telemetryModel,
};
