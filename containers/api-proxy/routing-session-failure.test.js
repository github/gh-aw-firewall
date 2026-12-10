'use strict';

const { createRoutingSessionFailure } = require('./routing-session-failure');

describe('routing session runtime failure', () => {
  function setup(overrides = {}) {
    const observer = { record: jest.fn() };
    const publishRoutingResult = jest.fn();
    const fatalExit = jest.fn();
    const state = createRoutingSessionFailure({
      hasMainRouting: true,
      getResult: () => ({ ok: true }),
      observer,
      publishRoutingResult,
      outputDir: '/output',
      fatalExit,
      ...overrides,
    });
    return { state, observer, publishRoutingResult, fatalExit };
  }

  test('success clears a provisional failure before publication', () => {
    const { state, publishRoutingResult } = setup();
    state.recordFailure('failed');
    state.recordSuccess();
    state.publishRuntimeFailure();
    expect(state.getTerminalFailure()).toBeUndefined();
    expect(publishRoutingResult).not.toHaveBeenCalled();
  });

  test('publishes the terminal failure once even when observation throws', () => {
    const { state, publishRoutingResult } = setup({ observer: { record: () => { throw new Error('log'); } } });
    state.recordFailure('failed');
    state.publishRuntimeFailure();
    state.recordFailure('later');
    state.publishRuntimeFailure();
    state.recordSuccess();
    state.publishRuntimeFailure();
    expect(state.getTerminalFailure()).toMatchObject({ code: 'failed', retryable: false });
    expect(publishRoutingResult).toHaveBeenCalledTimes(1);
    expect(publishRoutingResult).toHaveBeenCalledWith('/output', 'runtime-failure.json', state.getTerminalFailure());
  });

  test('unpublishable terminal failures trigger exit 78', () => {
    const publishRoutingResult = jest.fn(() => { throw new Error('write'); });
    const { state, fatalExit } = setup({ publishRoutingResult });
    state.recordFailure('failed');
    state.publishRuntimeFailure();
    expect(fatalExit).toHaveBeenCalledWith(78);
    expect(state.getTerminalFailure()).toMatchObject({ code: 'failed' });
  });

  test.each([
    { hasMainRouting: false },
    { getResult: () => undefined },
    { getResult: () => ({ ok: false }) },
  ])('does not publish without a successful main route: %j', overrides => {
    const { state, publishRoutingResult } = setup(overrides);
    state.recordFailure('failed');
    state.publishRuntimeFailure();
    expect(publishRoutingResult).not.toHaveBeenCalled();
  });
});
