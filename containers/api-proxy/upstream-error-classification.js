'use strict';

/**
 * Pattern matching the Copilot error for a model that is not yet visible in
 * the caller's entitlement catalogue.  The error is transient — the catalogue
 * is non-deterministic and often stabilises within seconds.
 */
const MODEL_NOT_SUPPORTED_PATTERN = /the requested model is not supported/i;

/**
 * Pattern matching the Copilot error for a model that exists in the catalogue
 * but is not accessible via the requested endpoint (e.g. /chat/completions).
 * This is a permanent per-endpoint restriction, not a transient catalogue issue.
 * Examples: "model \"gpt-5.4-mini\" is not accessible via the /chat/completions endpoint"
 */
const MODEL_ENDPOINT_BLOCKED_PATTERN = /not accessible via the .+? endpoint/i;
const DECISION_ENDPOINT_ERRORS = new Set(['unsupported_endpoint_for_model', 'unsupported_api_for_model', 'model_not_supported']);

/**
 * Return true when the response body contains a Copilot "model not supported"
 * error message.
 *
 * @param {Buffer|string} body
 * @returns {boolean}
 */
function parseModelNotSupportedFromBody(body) {
  return MODEL_NOT_SUPPORTED_PATTERN.test(body.toString('utf8'));
}

/**
 * Return true when the response body indicates the model is not accessible
 * via the requested endpoint.
 *
 * @param {Buffer|string} body
 * @returns {boolean}
 */
function parseModelEndpointBlockedFromBody(body) {
  return MODEL_ENDPOINT_BLOCKED_PATTERN.test(body.toString('utf8'));
}

function parseUpstreamRejection(body) {
  let envelope;
  try {
    envelope = JSON.parse(body.toString('utf8'));
  } catch {
    return { code: 'provider_unavailable' };
  }
  const error = envelope?.error;
  const { code, type, message } = error ?? {};
  return {
    code: typeof code === 'string' ? code : (typeof type === 'string' ? type : 'provider_unavailable'),
    message: typeof error === 'string' ? error : message ?? envelope?.message,
  };
}

function isSystemOneEndpointRejection(status, { code, message }) {
  if (status !== 400 && status !== 404) return false;
  return (status === 404 && code === 'model_not_found') || DECISION_ENDPOINT_ERRORS.has(code) ||
    ((code === 'provider_unavailable' || code === 'invalid_request_error') && typeof message === 'string' &&
      (parseModelNotSupportedFromBody(message) || parseModelEndpointBlockedFromBody(message)));
}

module.exports = {
  isSystemOneEndpointRejection,
  parseModelNotSupportedFromBody,
  parseModelEndpointBlockedFromBody,
  parseUpstreamRejection,
};
