'use strict';

jest.mock('./credential-protection', () => ({ rememberInjectedCredentials: jest.fn() }));
jest.mock('./model-eligibility', () => ({ pinRequestEligibility: jest.fn() }));
jest.mock('./catalogue-loader', () => ({ getCatalogueLoader: jest.fn() }));
jest.mock('./runtime-model-catalog', () => ({ captureRuntimePricing: jest.fn() }));
jest.mock('./providers/copilot-auth', () => ({ isGithubCopilotCatalogTarget: jest.fn() }));
jest.mock('./request-headers', () => ({
  isValidRequestId: jest.fn(),
  buildRequestHeaders: jest.fn(),
}));
jest.mock('./logging', () => ({
  generateRequestId: jest.fn(() => 'generated-id'),
  sanitizeForLog: jest.fn(value => value),
  logRequest: jest.fn(),
}));
jest.mock('./metrics', () => ({ gaugeInc: jest.fn(), gaugeDec: jest.fn(), increment: jest.fn() }));
jest.mock('./proxy-guards', () => ({ enforceGuards: jest.fn() }));
jest.mock('./wire-api-compat', () => ({ replaceUpstreamEndpoint: jest.fn() }));

const { pinRequestContext } = require('./proxy-request-context');
const { startRequestTelemetry, recordRequestFailure } = require('./proxy-request-telemetry');
const { getTransformErrorResponse } = require('./proxy-request-transform-error');
const { dispatchRequest } = require('./proxy-request-dispatch');
const { TRUSTED_SERVICE } = require('./trusted-service');
const { rememberInjectedCredentials } = require('./credential-protection');
const { pinRequestEligibility } = require('./model-eligibility');
const { getCatalogueLoader } = require('./catalogue-loader');
const { captureRuntimePricing } = require('./runtime-model-catalog');
const { isGithubCopilotCatalogTarget } = require('./providers/copilot-auth');
const { isValidRequestId, buildRequestHeaders } = require('./request-headers');
const { logRequest } = require('./logging');
const metrics = require('./metrics');
const { enforceGuards } = require('./proxy-guards');
const { replaceUpstreamEndpoint } = require('./wire-api-compat');

beforeEach(() => jest.clearAllMocks());

test('pins credentials before eligibility and preserves existing request snapshots and routing ID', () => {
  const catalogue = {};
  const pricing = {};
  const req = { headers: { 'x-request-id': 'client-id' }, awfRouting: { requestId: 'routing-id' }, awfCatalogue: catalogue, awfRuntimePricing: pricing };
  const headers = { [TRUSTED_SERVICE]: true };
  isGithubCopilotCatalogTarget.mockReturnValue(true);
  expect(pinRequestContext(req, headers, 'copilot', 'api.githubcopilot.com', 'https')).toBe('routing-id');
  expect(rememberInjectedCredentials).toHaveBeenCalledWith(req, headers);
  expect(rememberInjectedCredentials.mock.invocationCallOrder[0]).toBeLessThan(pinRequestEligibility.mock.invocationCallOrder[0]);
  expect(getCatalogueLoader).not.toHaveBeenCalled();
  expect(captureRuntimePricing).not.toHaveBeenCalled();
  expect(req).toMatchObject({
    awfTrustedService: true, awfModelCatalogAuthoritative: true, awfCatalogue: catalogue,
    awfRuntimePricing: pricing, awfFallbackTarget: { targetHost: 'api.githubcopilot.com', targetScheme: 'https' },
    awfOriginProvider: 'copilot', awfRouting: { requestId: 'routing-id' },
  });
  expect(Object.isFrozen(req.awfFallbackTarget)).toBe(true);
});

test.each([[true, 'client-id'], [false, 'generated-id']])('captures missing snapshots and resolves request ID (valid=%s)', (valid, expected) => {
  const req = { headers: { 'x-request-id': 'client-id' }, awfRouting: {} };
  getCatalogueLoader.mockReturnValue({ capture: () => 'catalogue' });
  captureRuntimePricing.mockReturnValue('pricing');
  isValidRequestId.mockReturnValue(valid);
  expect(pinRequestContext(req, {}, 'openai', 'example.com', 'http')).toBe(expected);
  expect(req).toMatchObject({ awfCatalogue: 'catalogue', awfRuntimePricing: 'pricing', awfRouting: { requestId: expected } });
});

test.each([
  [400, 'request_complete', { upstream_host: 'example.com' }],
  [503, 'request_transform_failed', { error_code: 'unavailable' }],
])('records start and failure telemetry for status %s', (statusCode, event, details) => {
  const req = { method: 'POST', url: '/v1/test?secret=value' };
  const res = { setHeader: jest.fn() };
  const span = {};
  const otel = { startRequestSpan: jest.fn(() => span), endSpan: jest.fn() };
  const context = { req, res, provider: 'openai', targetHost: 'example.com', requestId: 'id', otel };
  expect(startRequestTelemetry(context)).toBe(span);
  expect(otel.startRequestSpan).toHaveBeenCalledWith({ provider: 'openai', method: 'POST', path: '/v1/test', requestId: 'id' });
  expect(res.setHeader).toHaveBeenCalledWith('X-Request-ID', 'id');
  expect(metrics.gaugeInc).toHaveBeenCalledWith('active_requests', { provider: 'openai' });
  recordRequestFailure({ ...context, startTime: Date.now(), span, statusCode, event, details });
  expect(metrics.gaugeDec).toHaveBeenCalledWith('active_requests', { provider: 'openai' });
  expect(metrics.increment).toHaveBeenCalledWith('requests_total', { provider: 'openai', method: 'POST', status_class: `${Math.floor(statusCode / 100)}xx` });
  expect(logRequest).toHaveBeenLastCalledWith('warn', event, expect.objectContaining({ status: statusCode, ...details }));
  expect(otel.endSpan).toHaveBeenCalledWith(span, statusCode);
});

test('maps transform errors including optional retryability and defaults', () => {
  expect(getTransformErrorResponse(null)).toEqual({
    statusCode: 400, code: 'request_transform_failed', type: 'invalid_request_error',
    body: { error: { message: 'Request body transform failed', type: 'invalid_request_error', code: 'request_transform_failed' } },
  });
  expect(getTransformErrorResponse({ statusCode: 503, message: 'try again', type: 'service_error', code: 'busy', retryable: false })).toEqual({
    statusCode: 503, code: 'busy', type: 'service_error',
    body: { error: { message: 'try again', type: 'service_error', code: 'busy', retryable: false } },
  });
  expect(getTransformErrorResponse({ statusCode: '503', retryable: 'yes' }).body.error).not.toHaveProperty('retryable');
  expect(getTransformErrorResponse({ statusCode: '503' }).statusCode).toBe(400);
});

test.each([true, false])('builds headers and checks guards before dispatch (blocked=%s)', blocked => {
  const body = Buffer.from('body');
  const context = {
    body, inboundBytes: 10, req: {}, res: {}, provider: 'openai', requestId: 'id',
    startTime: 123, span: {}, targetHost: 'example.com', targetScheme: 'http',
    upstreamPath: '/original', injectHeaders: { authorization: 'injected' }, requestSigner: jest.fn(),
    codexCompatibility: {}, wireApiCompatibility: { upstreamEndpoint: '/replacement' }, wireApiSourceBody: Buffer.from('source'),
  };
  const send = jest.fn();
  const headers = { authorization: 'injected' };
  replaceUpstreamEndpoint.mockReturnValue('/replacement');
  buildRequestHeaders.mockReturnValue(headers);
  enforceGuards.mockReturnValue(blocked);
  expect(dispatchRequest(context, send)).toBe(!blocked);
  expect(metrics.increment).toHaveBeenCalledWith('request_bytes_total', { provider: 'openai' }, 4);
  expect(buildRequestHeaders).toHaveBeenCalledWith(body, 10, context.req, expect.objectContaining({
    injectHeaders: context.injectHeaders, wireApiCompatibility: context.wireApiCompatibility,
  }));
  expect(enforceGuards).toHaveBeenCalledWith(expect.objectContaining({ upstreamPath: '/replacement', targetScheme: 'http' }));
  expect(buildRequestHeaders.mock.invocationCallOrder[0]).toBeLessThan(enforceGuards.mock.invocationCallOrder[0]);
  if (blocked) {
    expect(send).not.toHaveBeenCalled();
  } else {
    expect(send).toHaveBeenCalledWith(headers, expect.objectContaining({
      body, upstreamPath: '/replacement', requestBytes: 4, requestSigner: context.requestSigner,
      wireApiSourceBody: context.wireApiSourceBody,
    }));
    expect(enforceGuards.mock.invocationCallOrder[0]).toBeLessThan(send.mock.invocationCallOrder[0]);
  }
});
