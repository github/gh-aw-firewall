'use strict';

const { createSubagentClassifier } = require('./routing-subagents');

const CAPABILITIES = {
  name: 'gh-aw-router',
  version: '1.0.0',
  routing_profiles: [
    { goal: 'cost', mode: 'economy' },
    { goal: 'cost', mode: 'balanced' },
    { goal: 'cost', mode: 'robust' },
  ],
  execution_catalogue: { models: [] },
};

const ECONOMY_CLASSIFICATION = {
  labels: { task_type: 'analyze', scope: 'local', task_complexity: 'easy' },
  mode: 'economy',
};

const ROBUST_CLASSIFICATION = {
  labels: { task_type: 'refactor', scope: 'subsystem', task_complexity: 'hard' },
  mode: 'robust',
};

function makeConversation(text) {
  return [{ role: 'user', parts: [{ text }] }];
}

function makeCatalogue(byProvider) {
  return {
    getSnapshot: jest.fn(async ({ provider }) => {
      const models = byProvider[provider];
      if (!models) return { provider, configured: false, discovery: 'failed' };
      return { provider, configured: true, discovery: 'complete', models };
    }),
  };
}

function makeHarness(overrides = {}) {
  const records = [];
  const planner = {
    health: jest.fn(async () => 204),
    capabilities: jest.fn(async () => CAPABILITIES),
    classify: jest.fn(async request => ({
      system_prompt: 'classify',
      prompt: request.conversation[0].parts[0].text,
      ranked_choices: request.models.map(choice => ({ ...choice })),
    })),
    route: jest.fn(),
    ...overrides.planner,
  };
  const executor = {
    execute: jest.fn(async () => ({
      statusCode: 200,
      body: Buffer.from(JSON.stringify({ output_text: JSON.stringify(ECONOMY_CLASSIFICATION) }), 'utf8'),
    })),
    checkBeforePrimary: jest.fn(),
    ...overrides.executor,
  };
  const catalogue = overrides.catalogue || makeCatalogue({
    copilot: [{ id: 'gpt-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 }],
    openai: [{ id: 'gpt-5.4', efforts: ['medium'], protocols: ['responses'], contextWindow: 128_000 }],
  });
  const subagents = overrides.subagents || {
    'failure-classifier': { provider: 'copilot', conversation: makeConversation('Classify failure logs.') },
    'code-reviewer': { provider: 'openai', conversation: makeConversation('Review subsystem refactor.') },
  };
  const classifier = createSubagentClassifier({
    subagentsFile: '/run/awf-routing/input/subagents.json',
    planner,
    catalogue,
    loadSubagents: overrides.loadSubagents || jest.fn(async () => subagents),
    executor,
    observer: { record: record => records.push(record) },
    routerIdentity: { name: 'gh-aw-router' },
    ...overrides.options,
  });
  return { classifier, planner, executor, catalogue, records };
}

describe('createSubagentClassifier', () => {
  test('waits for each staged provider before reading candidate pools', async () => {
    const { classifier, catalogue } = makeHarness();
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    const waitForProvider = jest.fn(provider => provider === 'openai' ? pending : Promise.resolve());
    const startup = classifier.run({ waitForProvider });
    await new Promise(resolve => setImmediate(resolve));
    expect(waitForProvider.mock.calls.map(([provider]) => provider)).toEqual(['copilot', 'openai']);
    expect(catalogue.getSnapshot).not.toHaveBeenCalled();
    release();
    await expect(startup).resolves.toEqual({ status: 'ready' });
    expect(catalogue.getSnapshot).toHaveBeenCalledTimes(2);
  });

  test('classifies multi-provider roles in parallel under bounded concurrency and caches frozen entries', async () => {
    let active = 0;
    let peak = 0;
    const subagents = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [
        `role-${i}`,
        { provider: i % 2 === 0 ? 'copilot' : 'openai', conversation: makeConversation(`task ${i}`) },
      ]),
    );
    const { classifier, catalogue, records } = makeHarness({
      subagents,
      executor: {
        execute: jest.fn(async req => {
          active++;
          peak = Math.max(peak, active);
          await new Promise(resolve => setTimeout(resolve, 15));
          active--;
          const classification = req.provider === 'openai' ? ROBUST_CLASSIFICATION : ECONOMY_CLASSIFICATION;
          return {
            statusCode: 200,
            body: Buffer.from(JSON.stringify({ output_text: JSON.stringify(classification) }), 'utf8'),
          };
        }),
      },
      options: { concurrency: 2 },
    });

    const summary = await classifier.run();

    expect(summary).toEqual({ status: 'ready' });
    expect(peak).toBe(2);
    // Built one candidate pool per distinct provider, not once per role.
    expect(catalogue.getSnapshot).toHaveBeenCalledTimes(2);
    expect(classifier.get('role-0')).toEqual({
      provider: 'copilot',
      conversation: makeConversation('task 0'),
      classification: ECONOMY_CLASSIFICATION,
    });
    expect(classifier.get('role-1')).toEqual({
      provider: 'openai',
      conversation: makeConversation('task 1'),
      classification: ROBUST_CLASSIFICATION,
    });
    expect(classifier.get('unknown-role')).toBeNull();
    expect(Object.isFrozen(classifier.get('role-0'))).toBe(true);
    expect(records.filter(r => r.stage === 'subagent_classification')).toHaveLength(6);
  });

  test('isolates provider-unavailable degradation to roles bound to that provider', async () => {
    const { classifier, records } = makeHarness({
      catalogue: makeCatalogue({
        copilot: [{ id: 'gpt-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 }],
      }),
    });

    const summary = await classifier.run();

    expect(summary).toEqual({ status: 'degraded' });
    expect(classifier.get('failure-classifier')).toEqual({
      provider: 'copilot',
      conversation: makeConversation('Classify failure logs.'),
      classification: ECONOMY_CLASSIFICATION,
    });
    expect(classifier.get('code-reviewer')).toEqual({
      provider: 'openai',
      conversation: makeConversation('Review subsystem refactor.'),
      classification: null,
    });
    expect(records).toContainEqual(expect.objectContaining({
      stage: 'subagent_classification',
      role: 'code-reviewer',
      provider: 'openai',
      degraded_classification: true,
      degraded_reason: 'provider_unavailable',
    }));
  });

  test('degrades non-fatally when awf-router is unreachable while preserving staged conversations', async () => {
    const { classifier, executor, records } = makeHarness({
      planner: {
        health: jest.fn(async () => {
          const error = new Error('connect ECONNREFUSED');
          error.code = 'ENOTFOUND';
          throw error;
        }),
      },
    });

    const summary = await classifier.run();

    expect(summary).toEqual({ status: 'degraded' });
    expect(executor.execute).not.toHaveBeenCalled();
    expect(classifier.get('failure-classifier')).toEqual({
      provider: 'copilot',
      conversation: makeConversation('Classify failure logs.'),
      classification: null,
    });
    expect(classifier.get('code-reviewer')).toEqual({
      provider: 'openai',
      conversation: makeConversation('Review subsystem refactor.'),
      classification: null,
    });
    expect(records.filter(r => r.stage === 'subagent_classification' && r.degraded_classification)).toHaveLength(2);
  });

  test('degrades non-fatally on startup timeout while retaining staged conversations', async () => {
    const { classifier } = makeHarness({
      executor: {
        execute: jest.fn(async (_req, { signal }) => new Promise((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), { once: true });
        })),
      },
      options: { startupTimeoutMs: 40, attemptTimeoutMs: 30 },
    });

    const summary = await classifier.run();

    expect(summary).toEqual({ status: 'degraded' });
    expect(classifier.get('failure-classifier')).toEqual({
      provider: 'copilot',
      conversation: makeConversation('Classify failure logs.'),
      classification: null,
    });
    expect(classifier.get('code-reviewer')).toEqual({
      provider: 'openai',
      conversation: makeConversation('Review subsystem refactor.'),
      classification: null,
    });
  });

  test('reserves maxRuns capacity for the main agent and degrades excess sub-agent roles', async () => {
    let invocationCount = 0;
    const { classifier, executor, records } = makeHarness({
      executor: {
        execute: jest.fn(async () => {
          invocationCount++;
          return {
            statusCode: 200,
            body: Buffer.from(JSON.stringify({ output_text: JSON.stringify(ECONOMY_CLASSIFICATION) }), 'utf8'),
          };
        }),
      },
      options: {
        concurrency: 2,
        getMaxRunsState: () => ({ invocationCount, maxRuns: 2, maxExceeded: invocationCount >= 2 }),
        getReservedRuns: () => 1,
      },
    });

    const summary = await classifier.run();

    expect(summary).toEqual({ status: 'degraded' });
    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect(invocationCount).toBe(1);
    expect(classifier.get('failure-classifier').classification).toEqual(ECONOMY_CLASSIFICATION);
    expect(classifier.get('code-reviewer').classification).toBeNull();
    expect(records).toContainEqual(expect.objectContaining({
      stage: 'subagent_classification',
      role: 'code-reviewer',
      degraded_classification: true,
      degraded_reason: 'max_runs_reserved',
    }));
  });

  test.each([2, 3])('preserves the main-agent run before classifier fallback with maxRuns=%i', async maxRuns => {
    let invocationCount = 0;
    const { classifier, executor, records } = makeHarness({
      subagents: { helper: { provider: 'copilot', conversation: makeConversation('Review the change.') } },
      catalogue: makeCatalogue({
        copilot: ['gpt-test', 'gpt-fallback'].map(id => ({
          id, efforts: ['low'], protocols: ['responses'], contextWindow: 128_000,
        })),
      }),
      executor: {
        execute: jest.fn(async () => {
          if (++invocationCount === 1) return { statusCode: 503 };
          return {
            statusCode: 200,
            body: Buffer.from(JSON.stringify({ output_text: JSON.stringify(ECONOMY_CLASSIFICATION) })),
          };
        }),
      },
      options: { getMaxRunsState: () => ({ invocationCount, maxRuns }) },
    });

    await expect(classifier.run()).resolves.toEqual({ status: maxRuns === 2 ? 'degraded' : 'ready' });
    expect(executor.execute).toHaveBeenCalledTimes(maxRuns - 1);
    expect(classifier.get('helper').classification).toEqual(maxRuns === 2 ? null : ECONOMY_CLASSIFICATION);
    if (maxRuns === 2) {
      expect(records).toContainEqual(expect.objectContaining({
        stage: 'subagent_classification',
        degraded_reason: 'max_runs_reserved',
      }));
    }
  });

  test('eagerly seeds initialSubagents and degrades immediately when jobDeadlineMs has already elapsed', async () => {
    const subagents = {
      'failure-classifier': { provider: 'copilot', conversation: makeConversation('Classify failure logs.') },
    };
    const { classifier, planner } = makeHarness({
      options: { initialSubagents: subagents },
    });

    // Seeded before run() is even invoked.
    expect(classifier.get('failure-classifier')).toEqual({
      provider: 'copilot',
      conversation: makeConversation('Classify failure logs.'),
      classification: null,
    });

    const summary = await classifier.run({ jobDeadlineMs: Date.now() - 1 });
    expect(summary).toEqual({ status: 'degraded' });
    expect(planner.health).not.toHaveBeenCalled();
    expect(classifier.get('failure-classifier').classification).toBeNull();
  });

  test('records each staged role without a classifier attempt when cancelled before preflight', async () => {
    const { classifier, planner, records } = makeHarness();

    await expect(classifier.run({ signal: AbortSignal.abort() })).resolves.toEqual({ status: 'degraded' });
    expect(planner.health).not.toHaveBeenCalled();
    expect(records).toEqual(['failure-classifier', 'code-reviewer'].map(role => expect.objectContaining({
      stage: 'subagent_classification',
      role,
      provider: classifier.get(role).provider,
      degraded_reason: 'routing_cancelled',
      classifier_attempts: 0,
    })));
  });

  test('degrades cleanly when the staged subagents file cannot be loaded', async () => {
    const { classifier } = makeHarness({
      loadSubagents: jest.fn(async () => { throw new Error('missing'); }),
    });

    const summary = await classifier.run();

    expect(summary).toEqual({ status: 'degraded' });
    expect(classifier.entries()).toEqual([]);
  });
});
