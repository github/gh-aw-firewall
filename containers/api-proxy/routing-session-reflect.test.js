'use strict';

const { getReflectState } = require('./routing-session-reflect');

describe('routing session reflect state', () => {
  const selection = { choice: { model: 'model' }, wire_model: 'wire' };

  test('reports absent, pending and failed routing', () => {
    expect(getReflectState(false, { code: 'error' }, selection)).toBeNull();
    expect(getReflectState(true, null, null)).toEqual({ status: 'pending', selection: null });
    expect(getReflectState(true, { code: 'error' }, selection)).toEqual({
      status: 'failed', failure_code: 'error', selection: null,
    });
  });

  test.each([
    [{}, 'copilot', null, '/chat/completions'],
    [{ choice: { model: 'model', effort: 'high' } }, 'copilot', 'high', '/responses'],
    [{ provider: 'anthropic' }, 'anthropic', null, '/v1/messages'],
    [{ provider: 'anthropic', endpoint: '/custom' }, 'anthropic', null, '/custom'],
  ])('derives provider, effort and endpoint from %j', (overrides, provider, effort, endpoint) => {
    expect(getReflectState(true, null, { ...selection, ...overrides })).toEqual({
      status: 'selected',
      selection: { provider, model: 'model', wire_model: 'wire', effort, endpoint },
    });
  });
});
