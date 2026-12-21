'use strict';

const { Readable, Writable } = require('stream');
const { getCurrentGuardChecks } = require('./guards/current-guard-checks');
const {
  isDecisionEndpointRejection, parseModelEndpointBlockedFromBody, parseModelNotSupportedFromBody, parseUpstreamRejection,
} = require('./upstream-error-classification');
const { createRoutingError } = require('./routing-errors');
const { isNativeAdapter } = require('./routing-catalogue');
const { ADMISSION_MODES, evaluateModelAdmission } = require('./model-admission');
const { DECISIONS_PATH, SYSTEM_ONE_PATH } = require('./proxy-utils');
const { isStreamingResponse } = require('./token-parsers');

const MAX_CLASSIFIER_RESPONSE_BYTES = 1_048_576;

class BufferedResponse extends Writable {
  constructor(maxBytes, isDecision) {
    super();
    this.maxBytes = maxBytes;
    this.isDecision = isDecision;
    this.responseTooLarge = false;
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
    if (this.responseTooLarge) {
      callback();
      return;
    }
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.bytes + buffer.length > this.maxBytes) {
      if (this.isDecision && this.statusCode >= 200 && this.statusCode < 300) {
        this.responseTooLarge = true;
        this.chunks.length = 0;
        const contentType = this.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
        const encoding = this.headers['content-encoding']?.trim().toLowerCase();
        // Only plain JSON reaches the bounded tracker and finalizes on upstream end.
        if (contentType === 'application/json' && !isStreamingResponse(this.headers) &&
            (!encoding || encoding === 'identity')) {
          callback();
          return;
        }
      }
      callback(createRoutingError('routing_contract_error', 'The classifier response exceeded its size limit'));
      return;
    }
    this.bytes += buffer.length;
    this.chunks.push(buffer);
    callback();
  }

  result() {
    if (this.responseTooLarge) return { statusCode: this.statusCode, responseTooLarge: true };
    return { statusCode: this.statusCode, headers: { ...this.headers }, body: Buffer.concat(this.chunks, this.bytes) };
  }
}

function normalizeResult(result, isDecision) {
  if (result.statusCode >= 200 && result.statusCode < 300) return result;
  const rejection = parseUpstreamRejection(result.body);
  const mayFallback = isDecision
    ? isDecisionEndpointRejection(result.statusCode, rejection)
    : result.statusCode >= 500 || parseModelNotSupportedFromBody(result.body) || parseModelEndpointBlockedFromBody(result.body);
  if (mayFallback) return { ...result, availabilityFailure: true };
  const { code } = rejection;
  return { ...result, terminal: { code, detail: `Classifier execution was rejected with ${code}` } };
}

function createPrimaryAdmissionCheck({ getGuardChecks = getCurrentGuardChecks } = {}) {
  return function checkBeforePrimary(request) {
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
  };
}

function createRoutingProviderExecutor({
  getAdapter,
  getCopilotAdapter,
  proxyRequest,
  checkRateLimit,
  getGuardChecks,
}) {
  if (typeof getAdapter !== 'function' && typeof getCopilotAdapter !== 'function') {
    throw createRoutingError('routing_configuration_error', 'The routing provider executor is incomplete');
  }
  const resolveAdapter = getAdapter || (provider => provider === 'copilot' ? getCopilotAdapter?.() : null);
  if (typeof resolveAdapter !== 'function' || typeof proxyRequest !== 'function' || typeof checkRateLimit !== 'function') {
    throw createRoutingError('routing_configuration_error', 'The routing provider executor is incomplete');
  }
  return Object.freeze({
    checkBeforePrimary: createPrimaryAdmissionCheck({ getGuardChecks }),

    execute(request, { signal } = {}) {
      if (request?.purpose !== 'routing_classification') {
        return Promise.reject(createRoutingError('routing_configuration_error', 'The provider executor requires a trusted routing purpose'));
      }
      const provider = request.provider || 'copilot';
      const isDecision = (provider === 'copilot' && request.path === SYSTEM_ONE_PATH) ||
        ((provider === 'copilot' || provider === 'openai') && request.path === DECISIONS_PATH);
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
      if (isDecision) req.headers['accept-encoding'] = 'identity';
      req.awfRequestContext = Object.freeze({ purpose: 'routing_classification', signal });
      req.awfEligibility = request.awfEligibility;
      req.awfEligibilityScope = request.awfEligibilityScope;
      req.awfReasoning = request.awfReasoning;
      const res = new BufferedResponse(MAX_CLASSIFIER_RESPONSE_BYTES, isDecision);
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
          if (res.responseTooLarge && error.code === 'routing_contract_error') settle(resolve, res.result());
          else settle(reject, error);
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

module.exports = { MAX_CLASSIFIER_RESPONSE_BYTES, createPrimaryAdmissionCheck, createRoutingProviderExecutor };
