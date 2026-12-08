'use strict';

const { PURPOSE } = require('./routing-controller');
const { proxyEligibilityStore } = require('./model-eligibility');
const { createRoutingError } = require('./routing-errors');
const {
  CONVERSATION,
  VALID_CLASSIFICATION,
  classifierBody,
  createHarness,
  rankFixture,
  replayRank,
  snapshot,
} = require('./routing-controller.helpers');

describe('routing controller', () => {
  it('pins eligibility, plans, guards, persists the receipt, then records selection', async () => {
    const events = [];
    const models = [{ id: 'gpt-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 }];
    const { controller } = createHarness({
      models,
      loadConversation: async () => { events.push('conversation'); return CONVERSATION; },
      planner: {
        health: async () => { events.push('health'); return 204; },
        capabilities: async () => {
          events.push('capabilities');
          return {
            name: 'gh-aw-router', version: '1.0.0',
            routing_profiles: [{ goal: 'cost', mode: 'balanced' }],
            execution_catalogue: { models: [] },
          };
        },
      },
      classifyResponse: request => {
        events.push('classify');
        return { system_prompt: 'classify', prompt: 'task', ranked_choices: request.models };
      },
      executeResult: () => {
        events.push('execute');
        return { statusCode: 200, body: classifierBody(JSON.stringify(VALID_CLASSIFICATION)) };
      },
      routeResponse: request => {
        events.push('route');
        const { id, model, effort } = request.models[0];
        return { ranked_choices: [{ id, model, effort }] };
      },
      checkBeforePrimary: () => { events.push('guard'); },
      dependencies: {
        eligibilityStore: { pin: () => { events.push('pin'); return proxyEligibilityStore.pin(); } },
        catalogue: { getSnapshot: async () => { events.push('catalogue'); return snapshot(models); } },
        observer: { record: record => events.push(record.stage) },
        adaptive: { job: { workflow: 'test', run_id: '1', attempt: 1 }, summary: null },
        writeAdaptiveReceipt: () => { events.push('persist'); },
      },
    });

    expect((await controller.run()).ok).toBe(true);
    expect(events).toEqual([
      'pin', 'catalogue', 'conversation', 'health', 'capabilities', 'classify',
      'classification', 'execute', 'route', 'guard', 'persist', 'selection',
    ]);
  });

  it('records a guard failure after classification without persisting or recording a selection', async () => {
    const events = [];
    const { controller } = createHarness({
      checkBeforePrimary: () => {
        events.push('guard');
        throw createRoutingError('ai_credits_limit_exceeded', 'Budget exhausted');
      },
      dependencies: {
        observer: { record: record => events.push(record.stage) },
        adaptive: { job: { workflow: 'test', run_id: '1', attempt: 1 }, summary: null },
        writeAdaptiveReceipt: () => { events.push('persist'); },
      },
    });
    await expect(controller.run()).resolves.toMatchObject({ ok: false, failure: { code: 'ai_credits_limit_exceeded' } });
    expect(events).toEqual(['classification', 'guard', 'failure']);
  });

  it('records a persistence exception as a failure, not a selection', async () => {
    const events = [];
    const { controller } = createHarness({
      checkBeforePrimary: () => { events.push('guard'); },
      dependencies: {
        observer: { record: record => events.push(record.stage) },
        adaptive: { job: { workflow: 'test', run_id: '1', attempt: 1 }, summary: null },
        writeAdaptiveReceipt: () => { events.push('persist'); throw new Error('write failed'); },
      },
    });
    await expect(controller.run()).resolves.toMatchObject({ ok: false, failure: { code: 'routing_configuration_error' } });
    expect(events).toEqual(['classification', 'guard', 'persist', 'failure']);
  });

  it('replays the ordinary route without opt-in: same pick, calls, planning bodies and log shape', async () => {
    const { controller, calls, records } = replayRank();
    const result = await controller.run();
    const selected = rankFixture.fullRank[0];
    expect(result).toEqual({
      ok: true, degradedClassification: false,
      selection: {
        schema: 'awf-routing-selection/v1', engine: 'copilot', provider: 'copilot',
        choice: selected, wire_model: 'model-a', endpoint: '/responses',
        selection_source: 'router', fallback_reason: null, fallback_tier: null,
      },
    });
    const offered = [...rankFixture.fullRank].sort((a, b) => a.id.localeCompare(b.id));
    expect(calls.classify).toEqual([{ conversation: CONVERSATION, models: offered }]);
    expect(calls.route).toEqual([{
      conversation: CONVERSATION, classification: VALID_CLASSIFICATION, objective: { goal: 'cost', mode: 'balanced' },
      models: offered.map(choice => ({ ...choice, context_window: 128_000 })),
    }]);
    expect(calls.execute).toHaveLength(1);
    expect(calls.checkBeforePrimary).toHaveLength(1);
    expect(calls.checkBeforePrimary[0].selection).toEqual(result.selection);
    expect(records).toEqual([
      { stage: 'classification', purpose: PURPOSE, attempt: 1, classifier_model: offered[0].model, classifier_effort: 'high' },
      {
        stage: 'selection', objective: { goal: 'cost', mode: 'balanced' }, provider: 'copilot',
        selected_provider: 'copilot', wire_model: 'model-a', endpoint: '/responses',
        selection_source: 'router', fallback_reason: null, fallback_tier: null,
        labels: VALID_CLASSIFICATION.labels, mode: 'balanced', classifier_model: offered[0].model, classifier_effort: 'high',
        router: { name: 'gh-aw-router', version: '1.0.0' },
        ranked_choices: rankFixture.fullRank.map(({ model, effort }) => ({ model, effort })),
        selected_id: selected.id, selected_model: selected.model, selected_effort: selected.effort,
        degraded_classification: false, degraded_reason: null, classifier_attempts: 1, eligible_choices: 5,
        conversation_sha256: expect.stringMatching(/^[0-9a-f]{64}$/), catalogue_overlap: 0, latency_ms: expect.any(Number),
      },
    ]);
  });

  it.each(rankFixture.cases)('reports top $topK from the same rank without changing routing', async ({
    topK, options,
  }) => {
    const { controller, calls, records } = replayRank({ config: { topK } });
    const { selection, routeOptions } = await controller.run();
    expect(routeOptions).toEqual({ ordinaryPick: rankFixture.ordinaryPick, options });
    expect(selection.choice).toEqual(rankFixture.fullRank[0]);
    expect(calls.checkBeforePrimary).toHaveLength(1);
    expect(calls.checkBeforePrimary[0].selection).toBe(selection);
    const offered = [...rankFixture.fullRank].sort((a, b) => a.id.localeCompare(b.id));
    expect(calls.classify).toHaveLength(1);
    expect(calls.classify[0].models).toEqual(offered);
    expect(calls.route).toHaveLength(1);
    expect(calls.route[0].models).toEqual(offered.map(c => ({ ...c, context_window: 128_000 })));
    expect(calls.execute).toHaveLength(1);
    expect(calls.execute[0].body.model).toBe('model-a');
    expect(records[1].ranked_choices).toEqual(rankFixture.fullRank.map(({ model, effort }) => ({ model, effort })));
    expect(records[1]).not.toHaveProperty('routeOptions');
  });

  it('reports only two distinct bases on a two-base permitted shortlist', async () => {
    const rank = rankFixture.fullRank.slice(0, 4);
    const { controller } = replayRank({
      config: { topK: 3, candidateModels: ['model-a', 'model-b'] }, routeResponse: () => ({ ranked_choices: rank }),
    });
    const { selection, routeOptions } = await controller.run();
    expect(selection.choice).toEqual(rank[0]);
    expect(routeOptions).toEqual({
      ordinaryPick: rankFixture.ordinaryPick,
      options: [rankFixture.ordinaryPick, { model: 'github-copilot/model-b', effort: 'high' }],
    });
  });

  it('refills past a multiplier-capped alternative but never substitutes for a blocked primary', async () => {
    const env = jest.replaceProperty(process, 'env', {
      ...process.env, AWF_MAX_MODEL_MULTIPLIER: '2', AWF_DEFAULT_MODEL_MULTIPLIER: '1',
      AWF_MODEL_MULTIPLIERS: JSON.stringify({ 'model-b': 3 }),
    });
    try {
      const { checkBeforePrimary } = require('./routing-provider-executor').createRoutingProviderExecutor({
        getAdapter: jest.fn(), proxyRequest: jest.fn(), checkRateLimit: jest.fn(),
      });
      const { controller, calls, records } = replayRank({ config: { topK: 2 }, checkBeforePrimary });
      const { selection, routeOptions } = await controller.run();
      expect(selection.choice).toEqual(rankFixture.fullRank[0]);
      expect(routeOptions).toEqual({
        ordinaryPick: rankFixture.ordinaryPick,
        options: [rankFixture.ordinaryPick, { model: 'github-copilot/model-c', effort: 'medium' }],
      });
      expect(records[1].ranked_choices).toEqual(rankFixture.fullRank.map(({ model, effort }) => ({ model, effort })));
      expect(calls.classify[0].models).toContainEqual(rankFixture.fullRank[3]);
      expect(calls.checkBeforePrimary).toHaveLength(1);

      process.env.AWF_MODEL_MULTIPLIERS = JSON.stringify({ 'model-a': 3 });
      const skipped = replayRank({ config: { topK: 2 }, checkBeforePrimary });
      await expect(skipped.controller.run()).resolves.toMatchObject({
        ok: true,
        selection: {
          wire_model: 'model-b',
          selection_source: 'router',
          fallback_reason: null,
          fallback_tier: null,
        },
      });

      process.env.AWF_MODEL_MULTIPLIERS = JSON.stringify({ 'model-a': 3, 'model-b': 3, 'model-c': 3 });
      const allBlocked = replayRank({ config: { topK: 2 }, checkBeforePrimary });
      await expect(allBlocked.controller.run()).resolves.toMatchObject({ ok: false, failure: { code: 'model_multiplier_cap_exceeded' } });
    } finally {
      env.restore();
    }
  });

  it.each([
    [{ dependencies: { policy: { disallowedModels: ['*'] } } }, 'model_policy_violation'],
    [{ config: { candidateModels: ['missing'] } }, 'no_route'],
  ])('does not soften an empty pool or policy failure: %s', async (overrides, code) => {
    const { controller, calls } = replayRank({
      ...overrides, config: { ...overrides.config, topK: 3 },
    });
    await expect(controller.run()).resolves.toMatchObject({ ok: false, failure: { code } });
    expect(calls.checkBeforePrimary).toHaveLength(0);
  });

  it.each([
    [{ planner: { route: async () => { throw { statusCode: 422, body: { code: 'no_route' } }; } } }, 'no_route'],
    [{ routeResponse: () => ({ ranked_choices: [...rankFixture.fullRank, rankFixture.fullRank[0]] }) }, 'routing_contract_error'],
    [{ routeResponse: () => ({ ranked_choices: [...rankFixture.fullRank, { id: 'foreign', model: 'openai/model-b' }] }) }, 'routing_contract_error'],
  ])('falls back without routeOptions when the router cannot produce a usable rank: %s', async (overrides, reason) => {
    const { controller } = replayRank({
      ...overrides, config: { ...overrides.config, topK: 3 },
    });
    const result = await controller.run();
    expect(result).toMatchObject({
      ok: true,
      selection: {
        selection_source: 'fallback',
        fallback_reason: reason,
        fallback_tier: 'unclassified',
      },
    });
    expect(result).not.toHaveProperty('routeOptions');
  });

  describe('two offered IDs for the same model and effort', () => {
    const models = ['model-b', 'github-copilot/model-b'].map(id =>
      ({ id, efforts: ['high'], protocols: ['responses'], contextWindow: 128_000 }));
    const routeResponse = req => ({
      ranked_choices: req.models.map(({ id, model, effort }) => ({ id, model, effort })).reverse(),
    });

    it('keeps the first ID and wire mapping without topK', async () => {
      const { controller, calls, records } = createHarness({ models, routeResponse });
      const result = await controller.run();
      const pair = { model: 'github-copilot/model-b', effort: 'high' };
      expect(result.ok).toBe(true);
      expect(result).not.toHaveProperty('routeOptions');
      expect(result.selection).toMatchObject({
        choice: { id: 'choice-0002', ...pair }, wire_model: 'github-copilot/model-b',
      });
      expect(records[1].ranked_choices).toEqual([pair, pair]);
      expect(calls.classify).toHaveLength(1);
      expect(calls.execute).toHaveLength(1);
      expect(calls.route).toHaveLength(1);
      expect(calls.checkBeforePrimary.map(call => call.selection)).toEqual([result.selection]);
    });

    it('falls back without routeOptions when topK rejects duplicate pairs from the router', async () => {
      const { controller } = createHarness({ models, routeResponse, config: { topK: 1 } });
      const result = await controller.run();
      expect(result).toMatchObject({
        ok: true,
        selection: {
          selection_source: 'fallback',
          fallback_reason: 'routing_contract_error',
          fallback_tier: 'unclassified',
        },
      });
      expect(result).not.toHaveProperty('routeOptions');
    });

    it('routes an adaptive run as ordinary routing would, with its receipt, rather than rejecting the pair', async () => {
      const writeAdaptiveReceipt = jest.fn();
      const job = { workflow: 'pr-sous-chef', run_id: '45000000812', attempt: 1 };
      const { controller } = createHarness({
        models, routeResponse,
        dependencies: { adaptive: { job, summary: null }, priceRoute: () => null, writeAdaptiveReceipt },
      });
      const result = await controller.run();
      expect(result.ok).toBe(true);
      expect(result.selection.choice).toMatchObject({ id: 'choice-0002' });
      expect(writeAdaptiveReceipt.mock.calls[0][0]).toMatchObject({ role: 'ordinary', reason: 'summary_missing' });
    });
  });
});
