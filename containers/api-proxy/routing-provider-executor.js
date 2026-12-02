'use strict';

const { Readable, Writable } = require('stream');
const { getCurrentGuardChecks } = require('./proxy-guards');
const { parseModelEndpointBlockedFromBody, parseModelNotSupportedFromBody } = require('./upstream-response');
const { createRoutingError } = require('./routing-errors');
const { isNativeAdapter } = require('./routing-catalogue');
const { ADMISSION_MODES, evaluateModelAdmission } = require('./model-admission');
const { SYSTEM_ONE_PATH } = require('./routing-decision-classifier');

const MAX_CLASSIFIER_RESPONSE_BYTES = 1_048_576;
const DECISION_ENDPOINT_ERRORS = new Set(['unsupported_endpoint_for_model', 'unsupported_api_for_model', 'model_not_supported']);

class BufferedResponse extends Writable {
  constructor(maxBytes) {
    super();
    this.maxBytes = maxBytes;
    this.statusCode = 200;
    this.headers = {};
    this.headersSent = false;
    this.chunks = [];
    this.bytes = 0;
  }

  setHeader(name, value) {
    this.headers[String(name).toLowerCase()] = value;
  }

  writeHead(statusCode, headers = {}) {
    this.statusCode = statusCode;
    for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    this.headersSent = true;
    return this;
  }

  _write(chunk, _encoding, callback) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.bytes + buffer.length > this.maxBytes) {
      callback(createRoutingError('routing_contract_error', 'The classifier response exceeded its size limit'));
      return;
    }
    this.bytes += buffer.length;
    this.chunks.push(buffer);
    callback();
  }

  result() {
    return { statusCode: this.statusCode, headers: { ...this.headers }, body: Buffer.concat(this.chunks, this.bytes) };
  }
}

function parseErrorBody(body) {
  try {
    const value = JSON.parse(body.toString('utf8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

function normalizeResult(result, isDecision) {
  if (result.statusCode >= 200 && result.statusCode < 300) return result;
  const parsed = parseErrorBody(result.body);
  const providerError = parsed?.error;
  const code = typeof providerError?.code === 'string'
    ? providerError.code
    : (typeof providerError?.type === 'string' ? providerError.type : 'provider_unavailable');
  const unavailable = () => parseModelNotSupportedFromBody(result.body) || parseModelEndpointBlockedFromBody(result.body);
  const message = providerError?.message ?? parsed?.message;
  const mayFallback = isDecision
    ? [400, 404].includes(result.statusCode) && (DECISION_ENDPOINT_ERRORS.has(code) ||
      ((code === 'provider_unavailable' || code === 'invalid_request_error') && typeof message === 'string' &&
        (parseModelNotSupportedFromBody(message) || parseModelEndpointBlockedFromBody(message))))
    : result.statusCode >= 500 || unavailable();
  if (mayFallback) return { ...result, availabilityFailure: true };
  return { ...result, terminal: { code, detail: `Classifier execution was rejected with ${code}` } };
}

function createRoutingProviderExecutor({
  getAdapter,
  getCopilotAdapter,
  proxyRequest,
  checkRateLimit,
  getGuardChecks = getCurrentGuardChecks,
}) {
  if (typeof getAdapter !== 'function' && typeof getCopilotAdapter !== 'function') {
    throw createRoutingError('routing_configuration_error', 'The routing provider executor is incomplete');
  }
  const resolveAdapter = getAdapter || (provider => provider === 'copilot' ? getCopilotAdapter?.() : null);
  if (typeof resolveAdapter !== 'function' || typeof proxyRequest !== 'function' || typeof checkRateLimit !== 'function') {
    throw createRoutingError('routing_configuration_error', 'The routing provider executor is incomplete');
  }
  return Object.freeze({
    checkBeforePrimary(request) {
      const { selection, awfEligibility, awfEligibilityScope } = request;
      const provider = selection.provider || 'copilot';
      const hasPricingCatalogue = Object.hasOwn(request, 'awfCatalogue');
      const hasPricingCache = request.awfPricingCache instanceof Map;
      const pricingOptions = hasPricingCatalogue || hasPricingCache
        ? {
          ...(hasPricingCatalogue ? { catalogue: request.awfCatalogue } : {}),
          ...(hasPricingCache ? { pricingCache: request.awfPricingCache } : {}),
        }
        : undefined;
      const decision = evaluateModelAdmission(selection.wire_model, provider, {
        mode: ADMISSION_MODES.LIVE,
        getGuardChecks,
        pricingOptions,
        requireVerifiedPricingUnderBudget: selection.selection_source === 'fallback',
        eligibilityRequest: { awfEligibility, awfEligibilityScope },
      });
      if (!decision.admitted) {
        throw createRoutingError(decision.code, decision.message);
      }
    },

    execute(request, { signal } = {}) {
      if (request?.purpose !== 'routing_classification') {
        return Promise.reject(createRoutingError('routing_configuration_error', 'The provider executor requires a trusted routing purpose'));
      }
      const provider = request.provider || 'copilot';
      const isDecision = request.path === SYSTEM_ONE_PATH;
      const adapter = resolveAdapter(provider);
      if (!isNativeAdapter(adapter, provider)) {
        return Promise.reject(createRoutingError('provider_unavailable', 'The selected native provider is not configured'));
      }
      const body = Buffer.from(JSON.stringify(request.body), 'utf8');
      const req = Readable.from([body]);
      req.method = 'POST';
      req.url = request.path;
      req.complete = false;
      req.headers = { accept: 'application/json', 'content-type': 'application/json', 'content-length': String(body.length) };
      req.awfRequestContext = Object.freeze({ purpose: 'routing_classification', signal });
      req.awfEligibility = request.awfEligibility;
      req.awfEligibilityScope = request.awfEligibilityScope;
      req.awfReasoning = request.awfReasoning;
      const res = new BufferedResponse(MAX_CLASSIFIER_RESPONSE_BYTES);
      return new Promise((resolve, reject) => {
        let settled = false;
        const settle = (fn, value) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          fn(value);
        };
        const onAbort = () => {
          const error = createRoutingError('routing_cancelled', 'Model routing was cancelled');
          req.destroy();
          res.destroy();
          settle(reject, error);
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        res.once('error', error => {
          if (isDecision && error.code === 'routing_contract_error' &&
              res.statusCode >= 200 && res.statusCode < 300) {
            settle(resolve, { statusCode: res.statusCode, responseTooLarge: true });
          } else {
            settle(reject, error);
          }
        });
        res.once('finish', () => settle(resolve, normalizeResult(res.result(), isDecision)));
        const dispatch = (headers) => {
          if (settled) return;
          proxyRequest(
            req, res, adapter.getTargetHost(req), headers, provider,
            adapter.getBasePath(req), null, adapter.getRequestSigner ? adapter.getRequestSigner() : null,
            adapter.getTargetScheme ? adapter.getTargetScheme(req) : 'https',
          );
        };
        try {
          if (checkRateLimit(req, res, provider, body.length)) return;
          if (adapter.renewableAuth) {
            adapter.getAuthHeaders(req).then(dispatch).catch(error => settle(reject, error));
          } else {
            dispatch(adapter.getAuthHeaders(req));
          }
        } catch (error) {
          settle(reject, error);
        }
      });
    },
  });
}

module.exports = { MAX_CLASSIFIER_RESPONSE_BYTES, createRoutingProviderExecutor };
