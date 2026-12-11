'use strict';

jest.mock('./upstream-protocol-translation', () => ({
  ...jest.requireActual('./upstream-protocol-translation'),
  createProtocolTranslation: jest.fn(),
}));

const { createProtocolTranslation } = require('./upstream-protocol-translation');
const { createModelFallback } = require('./attempt-recovery-fallback');

function setup({ chain = ['anthropic/second', 'next'], fallbackSource = 'explicit' } = {}) {
  const assessment = { compatibility: { status: 'compatible', features: [], reasons: [] } };
  const body = Buffer.from('{"model":"first","messages":[]}');
  const cancellation = {
    cancelled: false, responseStarted: true,
    cancel: jest.fn(() => { cancellation.cancelled = true; }),
  };
  const req = { method: 'POST', url: '/v1/chat/completions', awfRuntimePricing: {} };
  const res = { writeHead: jest.fn(), end: jest.fn() };
  const origin = {
    provider: 'openai', protocol: 'chat', body, sourceBody: body,
    failures: [{ provider: 'copilot', model: 'original', reason: 'upstream_5xx' }],
  };
  const context = {
    req, res, cancellation, body, provider: 'openai', requestId: 'fallback-test', startTime: 123, span: {},
    targetHost: 'api.openai.com', upstreamPath: req.url, origin, chain, fallbackSource,
    current: { model: 'first', location: 'body' },
    attempted: [{ provider: 'copilot', model: 'original' }, { provider: 'openai', model: 'first' }],
    isPermitted: model => model !== 'blocked',
  };
  const dependencies = {
    getBody: () => body, getRequestHeaders: () => ({}),
    getProviderAdapter: () => ({ isEnabled: () => true }),
    sendUpstreamRequest: jest.fn(), failBrokerAuth: jest.fn(),
    metrics: { gaugeDec: jest.fn(), gaugeInc: jest.fn(), increment: jest.fn() },
    otel: { endSpan: jest.fn() }, logRequest: jest.fn(),
    assessCandidate: jest.fn(() => assessment), observeDecision: jest.fn(),
  };
  const dispatch = jest.fn();
  const translation = {
    buildSameProviderAttempt: jest.fn(() => ({ assessment, dispatch })),
    buildOriginAttempt: jest.fn(),
    buildCrossProviderAttempt: jest.fn(() => Promise.resolve({})),
    dispatchCrossProviderAttempt: jest.fn(),
  };
  createProtocolTranslation.mockReturnValue(translation);
  const state = { fallbackTriggered: false, lastDecision: null, exhausted: false };
  const onModelFallback = createModelFallback(context, dependencies, state);
  return { context, dependencies, translation, state, onModelFallback, dispatch };
}

beforeEach(() => jest.clearAllMocks());

test('a failed same-provider rewrite advances synchronously to the next candidate', () => {
  const { dependencies, translation, onModelFallback, dispatch } = setup({ chain: ['second', 'next'] });
  translation.buildSameProviderAttempt.mockImplementationOnce(() => { throw new Error('rewrite failed'); });
  expect(onModelFallback()).toBe(true);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dependencies.observeDecision.mock.calls.map(([candidate, outcome]) => [candidate.model, outcome]))
    .toEqual([['second', 'skipped'], ['next', 'accepted']]);
  expect(onModelFallback()).toBe(false);
});

test('async build failures skip the candidate and continue once in chain order', async () => {
  const { context, dependencies, translation, state, onModelFallback, dispatch } = setup();
  translation.buildCrossProviderAttempt.mockRejectedValue(new Error('build failed'));
  expect(onModelFallback({ statusCode: 503, reason: 'upstream_5xx' })).toBe(true);
  expect(onModelFallback()).toBe(false);
  expect(state.fallbackTriggered).toBe(true);
  expect(dispatch).not.toHaveBeenCalled();
  await Promise.resolve();

  expect(translation.buildCrossProviderAttempt).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect(dependencies.observeDecision.mock.calls.map(([candidate, outcome]) => [candidate.model, outcome]))
    .toEqual([['second', 'skipped'], ['next', 'accepted']]);
  expect(state.lastDecision.candidate.model).toBe('second');
  expect(state.exhausted).toBe(false);
  expect(context.req.awfModelFallback).toMatchObject({
    requested_provider: 'copilot', requested_model: 'original', attempt: 2,
    provider: 'openai', model: 'next', from_model: 'first', from_provider: 'openai',
    reason: 'upstream_5xx', status: 503,
    failures: [...context.origin.failures, { provider: 'openai', model: 'first', reason: 'upstream_5xx', status: 503 }],
  });
  expect(dependencies.metrics.gaugeDec).not.toHaveBeenCalled();
});

test('cross-provider acceptance and accounting wait for the target build', async () => {
  const { context, dependencies, translation, onModelFallback } = setup();
  let finishBuild;
  translation.buildCrossProviderAttempt.mockImplementation((candidate, assess) => {
    assess({ upstreamPath: '/v1/messages', targetHost: 'api.anthropic.com', targetScheme: 'https' });
    return new Promise(resolve => { finishBuild = resolve; });
  });
  expect(onModelFallback()).toBe(true);
  expect(context.req.awfModelFallback).toBeUndefined();
  expect(dependencies.observeDecision).not.toHaveBeenCalled();
  const built = {};
  finishBuild(built);
  await Promise.resolve();

  expect(translation.dispatchCrossProviderAttempt).toHaveBeenCalledWith(built, expect.objectContaining({
    provider: 'anthropic', model: 'second',
  }));
  expect(dependencies.observeDecision).toHaveBeenCalledWith(
    expect.objectContaining({ model: 'second' }), 'accepted', expect.any(Object),
  );
  expect(dependencies.metrics.gaugeDec).toHaveBeenCalledWith('active_requests', { provider: 'openai' });
  expect(dependencies.metrics.gaugeInc).toHaveBeenCalledWith('active_requests', { provider: 'anthropic' });
});

test('async exhaustion observes the last skipped candidate once and abandons the original failure', async () => {
  const { dependencies, translation, state, onModelFallback } = setup({
    chain: ['anthropic/second', 'blocked'],
  });
  translation.buildCrossProviderAttempt.mockRejectedValue(new Error('build failed'));
  const abandon = jest.fn();
  expect(onModelFallback({ abandon })).toBe(true);
  await Promise.resolve();
  expect(state.exhausted).toBe(true);
  expect(state.lastDecision.candidate).toEqual({ provider: 'openai', model: null });
  expect(dependencies.observeDecision.mock.calls.map(([, outcome]) => outcome)).toEqual([
    'skipped', 'skipped', 'exhausted',
  ]);
  expect(abandon).toHaveBeenCalledTimes(1);
  expect(onModelFallback({ abandon })).toBe(false);
  expect(abandon).toHaveBeenCalledTimes(1);
});

test.each(['cancelled', 'headersSent', 'destroyed', 'writableEnded'])(
  'a completed async build is not dispatched after %s',
  async flag => {
    const { context, dependencies, translation, onModelFallback } = setup();
    expect(onModelFallback()).toBe(true);
    if (flag === 'cancelled') context.cancellation.cancelled = true;
    else context.res[flag] = true;
    await Promise.resolve();
    expect(context.cancellation.cancel).toHaveBeenCalledTimes(1);
    expect(dependencies.otel.endSpan).toHaveBeenCalledWith(context.span, 0);
    expect(translation.dispatchCrossProviderAttempt).not.toHaveBeenCalled();
    expect(context.req.awfModelFallback).toBeUndefined();
  },
);

test('broker authentication failures do not advance the chain', async () => {
  const { context, dependencies, translation, onModelFallback } = setup();
  translation.buildCrossProviderAttempt.mockRejectedValue({ code: 'token_broker_unavailable' });
  expect(onModelFallback()).toBe(true);
  await Promise.resolve();
  expect(dependencies.failBrokerAuth).toHaveBeenCalledWith({
    res: context.res, req: context.req, provider: 'openai', span: context.span,
  });
  expect(translation.buildSameProviderAttempt).not.toHaveBeenCalled();
  expect(dependencies.observeDecision).not.toHaveBeenCalled();
});

test('automatic model-not-supported exhaustion handles the response instead of abandoning', () => {
  const { context, dependencies, onModelFallback } = setup({
    chain: [], fallbackSource: 'automatic',
  });
  const abandon = jest.fn();
  context.req.awfRouting = {};
  expect(onModelFallback({ reason: 'model_not_supported', abandon })).toBe(true);
  expect(abandon).not.toHaveBeenCalled();
  expect(context.res.writeHead).toHaveBeenCalledWith(502, expect.any(Object));
  expect(JSON.parse(context.res.end.mock.calls[0][0]).error.code).toBe('model_fallback_exhausted');
  expect(dependencies.otel.endSpan).toHaveBeenCalledWith(context.span, 502);
  expect(dependencies.metrics.gaugeDec).toHaveBeenCalledWith('active_requests', { provider: 'openai' });
  expect(dependencies.metrics.increment).toHaveBeenCalledWith('requests_total', {
    provider: 'openai', method: 'POST', status_class: '5xx',
  });
  expect(context.req.awfRouting.localError).toEqual({
    type: 'model_fallback_exhausted', code: 'model_fallback_exhausted',
  });
});
