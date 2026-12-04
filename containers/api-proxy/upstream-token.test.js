const { EventEmitter } = require('events');
const { setupTokenTracking } = require('./upstream-token');

describe('upstream-token', () => {
  test('preserves the upstream path for non-OpenAI automatic decisions', () => {
    const trackTokenUsage = jest.fn();
    setupTokenTracking({}, Buffer.from('{}'), {
      requestId: 'copilot-systemone', provider: 'copilot', targetHost: 'api.githubcopilot.com',
      req: { url: '/systemone', awfRequestContext: { purpose: 'routing_classification' } },
      upstreamPath: '/v1/systemone', startTime: 123,
      trackTokenUsage, sanitizeForLog: value => value, metrics: {}, otel: {}, logRequest: jest.fn(),
    });
    expect(trackTokenUsage.mock.calls[0][1]).toEqual(expect.objectContaining({
      path: '/v1/systemone', automaticDecision: true, pathSource: undefined,
    }));
  });

  test('preserves the logical path for other OpenAI classification endpoints', () => {
    const trackTokenUsage = jest.fn();
    setupTokenTracking({}, Buffer.from('{}'), {
      requestId: 'private-systemone', provider: 'openai',
      req: { url: '/systemone', awfRequestContext: { purpose: 'routing_classification' } },
      upstreamPath: '/private/tenant/v1/systemone', startTime: 123,
      trackTokenUsage, sanitizeForLog: value => value, metrics: {}, otel: {}, logRequest: jest.fn(),
    });
    expect(trackTokenUsage.mock.calls[0][1]).toEqual(expect.objectContaining({
      path: '/systemone', pathSource: 'logical_request',
    }));
  });

  test('tracks the logical Decisions path without the private upstream base path', () => {
    const trackTokenUsage = jest.fn();
    setupTokenTracking({}, Buffer.from('{}'), {
      requestId: 'private-base', provider: 'openai',
      req: { url: '/decisions', awfRequestContext: { purpose: 'routing_classification' } },
      upstreamPath: '/private/tenant/v1/decisions', startTime: 123,
      trackTokenUsage, sanitizeForLog: value => value, metrics: {}, otel: {}, logRequest: jest.fn(),
    });
    expect(trackTokenUsage.mock.calls[0][1]).toEqual(expect.objectContaining({
      path: '/v1/decisions', pathSource: 'canonical_endpoint', automaticDecision: true, isDecisionEndpoint: true,
    }));
  });

  test.each([
    '/v1/decisions',
    '/v1\\decisions',
    '/v1/./decisions',
    '/openai/v1/unused/../decisions///?api-version=test#section',
    '//decisions',
    '///decisions',
  ])('uses the normalized upstream Decisions scope at %s, not the caller path', upstreamPath => {
    const { resetAiCreditsGuardForTests, getAiCreditsReflectState } = require('./guards/ai-credits-guard');
    resetAiCreditsGuardForTests();
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const trackTokenUsage = jest.fn();
    const otel = { setTokenAttributes: jest.fn(), setBudgetAttributes: jest.fn() };
    try {
      setupTokenTracking({}, Buffer.from(JSON.stringify({ model: 'gpt-6-luna' })), {
        requestId: 'req-decisions', provider: 'copilot', req: { url: '/responses' },
        upstreamPath, startTime: 123, span: {}, isStreaming: false,
        trackTokenUsage, sanitizeForLog: value => value, metrics: {}, otel, logRequest: jest.fn(),
      });
      const result = trackTokenUsage.mock.calls[0][1].onUsage({
        input_tokens: 1000, output_tokens: 50, cache_read_tokens: 400, cache_write_tokens: 300,
      }, 'gpt-6-luna');
      expect(result).toBeUndefined();
      expect(getAiCreditsReflectState().total).toBe(0);
      expect(logs.mock.calls.map(([line]) => line).join('')).toContain('unsupported_endpoint_ai_credits_pricing');
    } finally {
      logs.mockRestore();
      resetAiCreditsGuardForTests();
    }
  });

  test('accepts a normalized path consisting of multiple slashes', () => {
    const trackTokenUsage = jest.fn();
    expect(() => setupTokenTracking({}, Buffer.from('{}'), {
      requestId: 'req-slashes', provider: 'copilot', req: { url: '/v1/./..//' },
      upstreamPath: '///', startTime: 123, span: {}, isStreaming: false,
      trackTokenUsage, sanitizeForLog: value => value, metrics: {}, otel: {}, logRequest: jest.fn(),
    })).not.toThrow();
    expect(trackTokenUsage).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['/decisions', '/v1/responses', false],
    ['/responses', '/v1/decisions', true],
  ])('uses the wire-compatible upstream endpoint %s for pricing', (upstreamEndpoint, upstreamPath, priced) => {
    const { resetAiCreditsGuardForTests } = require('./guards/ai-credits-guard');
    resetAiCreditsGuardForTests();
    const trackTokenUsage = jest.fn();
    const logs = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      setupTokenTracking({}, Buffer.from('{}'), {
        requestId: 'req-wire', provider: 'copilot', req: { url: '/v1/responses' },
        upstreamPath, targetHost: 'api.githubcopilot.com', startTime: 123, span: {}, isStreaming: false,
        wireApiCompatibility: { requestedEndpoint: '/responses', upstreamEndpoint },
        trackTokenUsage, sanitizeForLog: value => value, metrics: {},
        otel: { setTokenAttributes: jest.fn(), setBudgetAttributes: jest.fn() }, logRequest: jest.fn(),
      });
      const result = trackTokenUsage.mock.calls[0][1].onUsage({ input_tokens: 1000 }, 'gpt-6-luna');
      expect(Boolean(result)).toBe(priced);
    } finally {
      logs.mockRestore();
      resetAiCreditsGuardForTests();
    }
  });

  test('extracts request model and wires OTEL usage/span callbacks', () => {
    const trackTokenUsage = jest.fn();
    const otel = {
      setTokenAttributes: jest.fn(),
      setBudgetAttributes: jest.fn(),
      endSpan: jest.fn(),
    };
    const logRequest = jest.fn();

    setupTokenTracking({}, Buffer.from(JSON.stringify({ model: 'gpt-5.4' })), {
      requestId: 'req-1',
      provider: 'copilot',
      req: { url: '/v1/chat/completions' },
      startTime: 123,
      billingInfo: null,
      initiatorSent: null,
      span: { id: 'span-1' },
      isStreaming: true,
      trackTokenUsage,
      sanitizeForLog: (value) => value,
      metrics: { increment: jest.fn(), observe: jest.fn() },
      otel,
      logRequest,
    });

    expect(trackTokenUsage).toHaveBeenCalledWith({}, expect.objectContaining({
      requestId: 'req-1',
      requestModel: 'gpt-5.4',
      path: '/v1/chat/completions',
    }));

    const trackingOptions = trackTokenUsage.mock.calls[0][1];
    trackingOptions.onUsage({ input_tokens: 1, output_tokens: 2, total_tokens: 3 }, 'gpt-5.4');
    trackingOptions.onSpanEnd(200);

    expect(otel.setTokenAttributes).toHaveBeenCalledWith(
      { id: 'span-1' },
      expect.objectContaining({ provider: 'copilot', model: 'gpt-5.4', streaming: true }),
    );
    expect(otel.setBudgetAttributes).toHaveBeenCalled();
    expect(otel.endSpan).toHaveBeenCalledWith({ id: 'span-1' }, 200);
  });

  test('passes the parsed x-awf-caller from the request to trackTokenUsage', () => {
    const { parseCallerHeader } = require('./caller-header');
    const trackTokenUsage = jest.fn();
    const caller = parseCallerHeader('subagent/file-summarizer');
    const options = {
      requestId: 'req-caller',
      provider: 'copilot',
      startTime: 123,
      billingInfo: null,
      initiatorSent: null,
      span: {},
      isStreaming: false,
      trackTokenUsage,
      sanitizeForLog: (value) => value,
      metrics: {},
      otel: {},
      logRequest: jest.fn(),
    };

    setupTokenTracking({}, Buffer.from('{}'), {
      ...options,
      req: { url: '/chat/completions', headers: { 'x-awf-caller': 'subagent/file-summarizer' }, awfCaller: caller },
    });
    expect(trackTokenUsage.mock.calls[0][1].caller).toBe(caller);
    expect(trackTokenUsage.mock.calls[0][1].purpose).toBeUndefined();

    setupTokenTracking({}, Buffer.from('{}'), { ...options, req: { url: '/chat/completions' } });
    expect(trackTokenUsage.mock.calls[1][1].caller).toBeNull();
  });

  test('settles enclave usage only through the token tracker finalizer', () => {
    const trackTokenUsage = jest.fn();
    const res = new EventEmitter();
    const budgetAttempt = {
      settle: jest.fn(),
      settleMissing: jest.fn(),
    };
    const req = {
      url: '/v1/chat/completions',
      awfEnclaveModelBudgetAttempt: budgetAttempt,
    };

    setupTokenTracking({}, Buffer.from('{}'), {
      requestId: 'req-close',
      provider: 'openai',
      req,
      res,
      startTime: Date.now(),
      billingInfo: null,
      initiatorSent: null,
      span: {},
      isStreaming: true,
      trackTokenUsage,
      sanitizeForLog: (value) => value,
      metrics: { increment: jest.fn(), observe: jest.fn() },
      otel: {
        setTokenAttributes: jest.fn(),
        setBudgetAttributes: jest.fn(),
        endSpan: jest.fn(),
      },
      logRequest: jest.fn(),
    });

    res.emit('close');
    expect(budgetAttempt.settleMissing).not.toHaveBeenCalled();

    const trackingOptions = trackTokenUsage.mock.calls[0][1];
    trackingOptions.onUsage({ input_tokens: 15, output_tokens: 0 }, 'gpt-5.4');
    expect(budgetAttempt.settle).toHaveBeenCalledWith({
      input_tokens: 15,
      output_tokens: 0,
    });
    expect(budgetAttempt.settleMissing).not.toHaveBeenCalled();
  });
});
