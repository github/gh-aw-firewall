'use strict';

const { createRoutingSessionSubagents } = require('./routing-session-subagents');

describe('routing session subagents', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  function setup(run) {
    const publishRoutingResult = jest.fn();
    const classifier = { run, get: jest.fn(() => 'cached') };
    const createSubagents = jest.fn(() => classifier);
    const subagents = createRoutingSessionSubagents({
      hasSubagents: true,
      parsedConfig: { subagentsFile: '/input/subagents.json' },
      createSubagents,
      readPrivateRoutingJson: () => ['cached'],
      publishRoutingResult,
      outputDir: '/nonexistent-awf-test-output',
      getReservedRuns: () => 3,
      subagentDeadline: Date.now() + 100,
    });
    return { subagents, classifier, createSubagents, publishRoutingResult };
  }

  test('publishes degraded readiness at the deadline, even if the classifier returns ready', async () => {
    const { subagents, publishRoutingResult } = setup(({ signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ status: 'ready' }));
    }));
    const pending = subagents.execute();
    jest.advanceTimersByTime(100);
    await pending;
    expect(publishRoutingResult).toHaveBeenCalledTimes(1);
    expect(publishRoutingResult).toHaveBeenCalledWith(
      '/nonexistent-awf-test-output', 'subagents-ready.json',
      { schema: 'awf-routing-subagents-ready/v1', status: 'degraded' },
    );
    expect(subagents.getClassification('role')).toBe('cached');
  });

  test('aborting startup prevents readiness publication', async () => {
    const { subagents, classifier, createSubagents, publishRoutingResult } = setup(jest.fn());
    expect(createSubagents.mock.calls[0][0].initialSubagents).toEqual(['cached']);
    subagents.abort();
    await expect(subagents.execute()).resolves.toEqual({ status: 'degraded' });
    jest.advanceTimersByTime(100);
    expect(classifier.run).not.toHaveBeenCalled();
    expect(publishRoutingResult).not.toHaveBeenCalled();
  });
});
