'use strict';

const {
  createDispatchRetryHandlers, MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS,
} = require('./upstream-dispatch-retry');

function setup(modelNotSupportedRetryCount = 0, hasRetried = false) {
  const requestHeaders = { 'content-length': '2' };
  const cancellation = { cancelled: false };
  const context = {
    body: Buffer.from('{}'), targetHost: 'api.example.com', upstreamPath: '/v1/chat/completions',
    req: {}, res: {}, provider: 'openai', requestId: 'retry-test', startTime: 123, span: {},
    requestBytes: 2, requestSigner: jest.fn(), hasRetried, modelNotSupportedRetryCount,
    targetScheme: 'https', codexCompatibility: {}, wireApiCompatibility: {},
    wireApiSourceBody: Buffer.from('{}'), wireApiEndpointRetryAttempted: true,
    attemptedModels: [{ provider: 'openai', model: 'fixture' }], fallbackOrigin: {},
    protocolTranslation: {},
  };
  let resolveSleep;
  const sleep = jest.fn(() => new Promise(resolve => { resolveSleep = resolve; }));
  const sendUpstreamRequest = jest.fn();
  const handlers = createDispatchRetryHandlers({ ...context, requestHeaders, cancellation }, {
    sleep, sendUpstreamRequest,
  });
  return {
    context, requestHeaders, cancellation, sleep, sendUpstreamRequest, handlers,
    resolveSleep: () => resolveSleep(),
  };
}

test('preserves the retry delay exports through both public facades', () => {
  expect(MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS).toEqual([1000, 2000]);
  expect(require('./upstream-dispatch').MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS)
    .toBe(MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS);
  expect(require('./upstream-http').MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS)
    .toBe(MODEL_NOT_SUPPORTED_RETRY_DELAYS_MS);
});

test.each([
  [0, 1000, false],
  [1, 2000, false],
  [2, 2000, true],
])('schedules retry %i after %i ms and preserves attempt context', async (count, delay, hasRetried) => {
  const h = setup(count, hasRetried);
  h.handlers.onModelNotSupportedRetry();
  expect(h.sleep).toHaveBeenCalledWith(delay);
  expect(h.sendUpstreamRequest).not.toHaveBeenCalled();

  h.resolveSleep();
  await Promise.resolve();

  expect(h.sendUpstreamRequest).toHaveBeenCalledTimes(1);
  expect(h.sendUpstreamRequest).toHaveBeenCalledWith(h.requestHeaders, {
    ...h.context, modelNotSupportedRetryCount: count + 1,
  });
  expect(h.context.modelNotSupportedRetryCount).toBe(count);
});

test('suppresses a scheduled retry when cancellation occurs during backoff', async () => {
  const h = setup();
  h.handlers.onModelNotSupportedRetry();
  h.cancellation.cancelled = true;
  h.resolveSleep();
  await Promise.resolve();
  expect(h.sendUpstreamRequest).not.toHaveBeenCalled();
});

test('retries replacement headers immediately without incrementing model retries', () => {
  const h = setup(1);
  const retryHeaders = { 'x-retry': 'fixture' };
  h.sendUpstreamRequest.mockReturnValue('dispatched');
  expect(h.handlers.onRetry(retryHeaders)).toBe('dispatched');
  expect(h.sleep).not.toHaveBeenCalled();
  expect(h.sendUpstreamRequest).toHaveBeenCalledWith(retryHeaders, {
    ...h.context, hasRetried: true,
  });
  expect(h.context.hasRetried).toBe(false);
});
