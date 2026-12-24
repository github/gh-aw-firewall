'use strict';

const { createFallbackRetryHandlers, rebuildCopilotWireApiFallback } = require('./upstream-fallback');
const { selectModelEndpointFallback } = require('./upstream-fallback-selection');
const { recordSubstitution } = require('./recovery-state');

const compatible = { compatibility: { status: 'compatible' } };
const incompatible = { compatibility: { status: 'incompatible' } };

function context(overrides = {}) {
  const body = Buffer.from(JSON.stringify({ model: 'first', messages: [], reasoning_effort: 'high' }));
  return {
    body, targetHost: 'example.com', targetScheme: 'https', upstreamPath: '/v1/chat/completions',
    req: {
      url: '/v1/chat/completions',
      awfModelCandidates: ['first', 'denied', 'broken', 'incompatible', 'Next'],
      awfModelCandidateEntries: [{ model: 'Next', effort: null }],
      awfRouting: { onModelFallback: jest.fn(), onEndpointTranslation: jest.fn() },
    },
    res: {}, provider: 'openai', requestId: 'request', startTime: 1, span: {},
    requestSigner: jest.fn(), hasRetried: false, modelNotSupportedRetryCount: 0,
    attemptedModels: [], origin: { provider: 'openai', protocol: 'chat', sourceBody: body },
    requestHeaders: { 'content-length': String(body.length), 'transfer-encoding': 'chunked' },
    cancellation: { cancelled: false },
    assessCandidate: jest.fn((candidate) => candidate.model === 'incompatible' ? incompatible : compatible),
    observeDecision: jest.fn(), sendUpstreamRequest: jest.fn(),
    isPermitted: jest.fn((model) => {
      if (model === 'broken') throw new Error('permission unavailable');
      return model !== 'denied';
    }),
    ...overrides,
  };
}

test('model retry fails closed, skips incompatible candidates, and dispatches the next permitted candidate', () => {
  const ctx = context();
  const { onModelEndpointBlockedRetry } = createFallbackRetryHandlers(ctx);
  expect(onModelEndpointBlockedRetry()).toBe(true);
  expect(ctx.isPermitted.mock.calls.map(([model]) => model)).toEqual(['denied', 'broken', 'incompatible', 'Next']);
  expect(ctx.observeDecision.mock.calls.map(([candidate, outcome]) => [candidate.model, outcome])).toEqual([
    [null, 'skipped'], [null, 'skipped'], ['incompatible', 'skipped'], ['Next', 'accepted'],
  ]);
  const [headers, request] = ctx.sendUpstreamRequest.mock.calls[0];
  expect(JSON.parse(request.body)).toEqual({ model: 'Next', messages: [] });
  expect(headers).toEqual({ 'content-length': String(request.body.length) });
  expect(request.attemptedModels).toEqual([{ provider: 'openai', model: 'first' }, { provider: 'openai', model: 'Next' }]);
  expect(ctx.req.awfRouting.onModelFallback).toHaveBeenCalledWith({
    requested_model: 'first', model: 'Next', provider: 'openai', from_model: 'first',
    reason: 'model_endpoint_incompatible',
  });
});

test('model retry carries pre-dispatch recovery history when attempted models are empty', () => {
  const ctx = context();
  ctx.body = Buffer.from(JSON.stringify({ model: 'replacement', messages: [] }));
  ctx.req.awfModelCandidates = ['replacement', 'Next'];
  recordSubstitution(ctx.req, 'automatic', [{ provider: 'openai', model: 'original' }], {
    provider: 'openai', model: 'replacement',
  });

  expect(createFallbackRetryHandlers(ctx).onModelEndpointBlockedRetry()).toBe(true);
  expect(ctx.sendUpstreamRequest.mock.calls[0][1].attemptedModels).toEqual([
    { provider: 'openai', model: 'original' },
    { provider: 'openai', model: 'replacement' },
    { provider: 'openai', model: 'Next' },
  ]);
});

test('permission exhaustion observes a redacted decision and never dispatches', () => {
  const ctx = context({ isPermitted: jest.fn(() => { throw new Error('permission unavailable'); }) });
  expect(createFallbackRetryHandlers(ctx).onModelEndpointBlockedRetry()).toBe(false);
  expect(ctx.observeDecision).toHaveBeenLastCalledWith({ provider: 'openai', model: null }, 'exhausted', compatible);
  expect(ctx.sendUpstreamRequest).not.toHaveBeenCalled();
});

test('selector deduplicates denied models and rechecks the actual request before returning a candidate', () => {
  const ctx = context();
  ctx.req.awfModelCandidates = ['first', 'denied', 'DENIED', 'incompatible', 'Next'];
  ctx.isPermitted = jest.fn(model => model.toLowerCase() !== 'denied');
  let nextAssessments = 0;
  ctx.assessCandidate = jest.fn(candidate => {
    if (candidate.model === 'Next') return ++nextAssessments === 1 ? compatible : incompatible;
    if (candidate.model === 'incompatible') return incompatible;
    return compatible;
  });
  expect(selectModelEndpointFallback(ctx)).toBeNull();
  expect(ctx.isPermitted.mock.calls.map(([model]) => model)).toEqual(['denied', 'DENIED', 'incompatible', 'Next']);
  expect(ctx.observeDecision.mock.calls.map(([candidate, outcome]) => [candidate.model, outcome])).toEqual([
    [null, 'skipped'], ['incompatible', 'skipped'], ['Next', 'skipped'], ['Next', 'exhausted'],
  ]);
  expect(ctx.sendUpstreamRequest).not.toHaveBeenCalled();
});

test('query-specified effort is not overwritten by candidate body effort', () => {
  const ctx = context();
  ctx.req.awfModelCandidates = ['first', 'Next?effort=low'];
  ctx.req.awfModelCandidateEntries = [{ model: 'Next?effort=low', effort: 'medium' }];
  const result = selectModelEndpointFallback(ctx);
  expect(JSON.parse(result.newBody)).toEqual({ model: 'Next?effort=low', messages: [], reasoning_effort: 'high' });
  expect(ctx.assessCandidate.mock.calls[0][4]).toBe(ctx.origin.sourceBody);
});

test('explicit fallback and cancellation disable model retry', () => {
  expect(createFallbackRetryHandlers(context({ fallbackSource: 'explicit' })).onModelEndpointBlockedRetry).toBeNull();
  const ctx = context({ cancellation: { cancelled: true } });
  expect(createFallbackRetryHandlers(ctx).onModelEndpointBlockedRetry()).toBe(false);
  expect(ctx.isPermitted).not.toHaveBeenCalled();
});

test('wire retry dispatches the same model on the alternate endpoint once', () => {
  const sourceBody = Buffer.from('{"model":"first","messages":[]}');
  const ctx = context({
    provider: 'copilot', upstreamPath: '/v1/responses?test=1', wireApiSourceBody: sourceBody,
    origin: { provider: 'copilot', protocol: 'chat', sourceBody },
  });
  expect(createFallbackRetryHandlers(ctx).onWireApiEndpointRetry()).toBe(true);
  const [headers, request] = ctx.sendUpstreamRequest.mock.calls[0];
  expect(headers).toEqual({ 'content-length': String(sourceBody.length), 'accept-encoding': 'identity' });
  expect(request).toEqual(expect.objectContaining({
    body: sourceBody, upstreamPath: '/v1/chat/completions?test=1', wireApiEndpointRetryAttempted: true,
    wireApiCompatibility: { requestedEndpoint: '/chat/completions', upstreamEndpoint: '/chat/completions', passthrough: true },
  }));
  expect(createFallbackRetryHandlers({ ...ctx, wireApiEndpointRetryAttempted: true }).onWireApiEndpointRetry()).toBe(false);
});

test('wire retry rejects incompatible alternate endpoint before dispatch', () => {
  const ctx = context({
    provider: 'copilot', wireApiSourceBody: Buffer.from('{"model":"first","messages":[]}'),
    assessCandidate: jest.fn(() => incompatible),
  });
  expect(() => createFallbackRetryHandlers(ctx).onWireApiEndpointRetry()).toThrow('Fallback request compatibility was not established');
  expect(ctx.observeDecision.mock.calls.map(([, outcome]) => outcome)).toEqual(['skipped']);
  expect(ctx.sendUpstreamRequest).not.toHaveBeenCalled();
});

test('wire body rebuilding rejects malformed inputs and preserves model and effort', () => {
  const req = { url: '/v1/chat/completions' };
  expect(rebuildCopilotWireApiFallback(Buffer.from('invalid'), 'next', req, req.url)).toBeNull();
  const result = rebuildCopilotWireApiFallback(Buffer.from('{"model":"first","messages":[]}'), 'next', req, req.url, true, 'low');
  expect(JSON.parse(result.wireApiSourceBody)).toEqual({ model: 'next', messages: [], reasoning_effort: 'low' });
});
