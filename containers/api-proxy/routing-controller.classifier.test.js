'use strict';

const {
  CLASSIFIER_ATTEMPT_TIMEOUT_MS,
  CLASSIFIER_MAX_ATTEMPTS,
  PURPOSE,
  ROUTING_BOOTSTRAP_TIMEOUT_MS,
} = require('./routing-controller');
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
  it('shortlists topK from the winning router choice when an earlier choice fails a non-cap guard', async () => {
    const { controller } = replayRank({
      config: { topK: 1 },
      checkBeforePrimary: ({ selection }) => {
        if (selection.wire_model === 'model-a') {
          throw createRoutingError('pricing_resolution_error', 'unpriced');
        }
      },
    });
    const result = await controller.run();
    expect(result.ok).toBe(true);
    expect(result.selection).toMatchObject({
      wire_model: 'model-b',
      selection_source: 'router',
    });
    expect(result.routeOptions).toEqual({
      ordinaryPick: { model: 'github-copilot/model-b', effort: 'high' },
      options: [{ model: 'github-copilot/model-b', effort: 'high' }],
    });
  });

  it('fails with the first reason when guards veto every candidate', async () => {
    const { controller, calls, records } = replayRank({
      config: { topK: 3 },
      checkBeforePrimary: () => { throw createRoutingError('ai_credits_limit_exceeded', 'Budget exhausted'); },
    });
    await expect(controller.run()).resolves.toMatchObject({ ok: false, failure: { code: 'ai_credits_limit_exceeded' } });
    expect(calls.checkBeforePrimary[0].selection.choice).toMatchObject(rankFixture.ordinaryPick);
    const checked = calls.checkBeforePrimary.map(call => call.selection.choice.id);
    expect(new Set(checked)).toEqual(new Set(rankFixture.fullRank.map(choice => choice.id)));
    expect(checked).toHaveLength(rankFixture.fullRank.length);
    expect(records.map(r => r.stage)).toEqual(['classification', 'failure']);
  });

  it('pins trusted eligibility before discovery and shares it with classifier retries and the final preflight', async () => {
    const { proxyEligibilityStore, evaluateModelEligibility } = require('./model-eligibility');
    const { resolveModelIdentity } = require('./model-identity');
    const scope = { provider: 'copilot', channel: 'copilot-api' };
    const eligibilityStore = { pin: jest.fn(() => proxyEligibilityStore.pin()) };
    proxyEligibilityStore.replaceTrustedEvidence({
      models: [{
        identity: resolveModelIdentity('blocked-test', 'copilot').identity,
        harnesses: [{
          name: 'copilot', scheme: 'semver', minimum: '1.2.0', scope,
          reason: 'Fixture requires a compatible routing harness',
          provenance: { authority: 'maintained', source: 'fixture' },
        }],
      }],
    });
    const models = ['blocked-test', 'gpt-test', 'gpt-next'].map(id => ({
      id, efforts: ['low'], protocols: ['responses'], contextWindow: 128_000,
    }));
    const { controller, calls } = createHarness({
      models,
      dependencies: { eligibilityStore, eligibilityScope: scope, catalogue: { getSnapshot: async () => {
        proxyEligibilityStore.replaceTrustedEvidence({});
        return snapshot(models);
      } } },
      executeResult: attempt => attempt === 1 ? { statusCode: 503 } : {
        statusCode: 200, body: classifierBody(JSON.stringify(VALID_CLASSIFICATION)),
      },
    });
    try {
      expect((await controller.run()).ok).toBe(true);
      await controller.run();
      expect(eligibilityStore.pin).toHaveBeenCalledTimes(1);
      expect(calls.classify[0].models.map(model => model.model)).not.toContain('github-copilot/blocked-test');
      expect(calls.execute).toHaveLength(2);
      const pin = calls.execute[0].awfEligibility;
      expect(calls.execute[1].awfEligibility).toBe(pin);
      expect(calls.checkBeforePrimary[0].awfEligibility).toBe(pin);
      expect(calls.execute[0].awfEligibilityScope).toEqual(scope);
      expect(Object.isFrozen(calls.execute[0].awfEligibilityScope)).toBe(true);
      expect(calls.execute[1].awfEligibilityScope).toBe(calls.execute[0].awfEligibilityScope);
      expect(calls.checkBeforePrimary[0].awfEligibilityScope).toBe(calls.execute[0].awfEligibilityScope);
      expect(evaluateModelEligibility('blocked-test', 'copilot', { awfEligibility: pin }).admitted).toBe(false);
      expect(evaluateModelEligibility('blocked-test', 'copilot', {}).admitted).toBe(true);
    } finally {
      proxyEligibilityStore.replaceTrustedEvidence({});
    }
  });

  it('exposes its bounded constants', () => {
    expect(ROUTING_BOOTSTRAP_TIMEOUT_MS).toBe(90_000);
    expect(CLASSIFIER_ATTEMPT_TIMEOUT_MS).toBe(30_000);
    expect(CLASSIFIER_MAX_ATTEMPTS).toBe(2);
    expect(PURPOSE).toBe('routing_classification');
  });

  it('produces exactly one immutable selection with the contracted planning bodies', async () => {
    const { controller, calls, records } = createHarness({
      catalogueModels: [{ model: 'github-copilot/gpt-test', efforts: ['low'] }],
    });
    const result = await controller.run();

    expect(result.ok).toBe(true);
    expect(result.selection).toEqual({
      schema: 'awf-routing-selection/v1',
      engine: 'copilot',
      provider: 'copilot',
      choice: { id: 'choice-0001', model: 'github-copilot/gpt-test', effort: 'low' },
      wire_model: 'gpt-test',
      endpoint: '/responses',
      selection_source: 'router',
      fallback_reason: null,
      fallback_tier: null,
    });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.selection)).toBe(true);
    expect(Object.isFrozen(result.selection.choice)).toBe(true);
    expect(result.degradedClassification).toBe(false);
    expect(result.degradedReason).toBeUndefined();

    expect(Object.keys(calls.classify[0]).sort()).toEqual(['conversation', 'models']);
    expect(calls.classify[0].conversation).toEqual(CONVERSATION);
    expect(Object.keys(calls.route[0]).sort()).toEqual(['classification', 'conversation', 'models', 'objective']);
    expect(calls.route[0].objective).toEqual({ goal: 'cost', mode: 'balanced' });
    expect(calls.route[0].classification).toEqual(VALID_CLASSIFICATION);
    expect(calls.route[0].conversation).toEqual(calls.classify[0].conversation);
    expect(calls.route[0].models[0].context_window).toBe(128_000);

    expect(calls.execute[0].purpose).toBe(PURPOSE);
    expect(calls.checkBeforePrimary[0].selection).toBe(result.selection);

    const selectionRecord = records.find(record => record.stage === 'selection');
    expect(selectionRecord).toMatchObject({
      objective: { goal: 'cost', mode: 'balanced' },
      provider: 'copilot',
      selected_provider: 'copilot',
      wire_model: 'gpt-test',
      endpoint: '/responses',
      labels: VALID_CLASSIFICATION.labels,
      mode: VALID_CLASSIFICATION.mode,
      classifier_model: 'github-copilot/gpt-test',
      classifier_effort: 'low',
      router: { name: 'gh-aw-router', version: '1.0.0' },
      ranked_choices: [{ model: 'github-copilot/gpt-test', effort: 'low' }],
      selected_id: 'choice-0001',
      selected_model: 'github-copilot/gpt-test',
      selected_effort: 'low',
      degraded_classification: false,
      degraded_reason: null,
      classifier_attempts: 1,
      eligible_choices: 1,
      catalogue_overlap: 1,
    });
    expect(typeof selectionRecord.latency_ms).toBe('number');
    expect(selectionRecord.conversation_sha256).toBe(
      require('crypto').createHash('sha256').update(JSON.stringify(CONVERSATION)).digest('hex'),
    );
    expect(JSON.stringify(records)).not.toContain('add a test');
    expect(JSON.stringify(records)).not.toContain('classify the task');
  });

  it('routes Anthropic candidates through Messages without changing the selected provider', async () => {
    const { controller, calls } = createHarness({
      provider: 'anthropic',
      models: [{
        id: 'claude-opus-5-5',
        efforts: ['medium'],
        protocols: ['messages'],
        contextWindow: 1_000_000,
      }],
    });

    const result = await controller.run();
    expect(result.selection.provider).toBe('anthropic');
    expect(result.selection.choice.model).toBe('anthropic/claude-opus-5-5');
    expect(calls.execute[0]).toMatchObject({
      path: '/v1/messages',
      provider: 'anthropic',
      body: { output_config: { effort: 'medium' } },
    });
  });

  it('routes Copilot Claude reasoning candidates through Chat Completions', async () => {
    const { controller, calls } = createHarness({
      models: [{
        id: 'claude-sonnet-5',
        efforts: ['max'],
        protocols: ['messages', 'chat-completions'],
        contextWindow: 1_000_000,
      }],
    });
    const result = await controller.run();
    expect(result.selection).toMatchObject({
      provider: 'copilot',
      choice: { model: 'github-copilot/claude-sonnet-5', effort: 'max' },
      endpoint: '/chat/completions',
    });
    expect(calls.execute[0]).toMatchObject({
      path: '/chat/completions',
      body: { reasoning_effort: 'max' },
    });
  });

  it('adds the Chat Completions endpoint to an effortless selection', async () => {
    const { controller } = createHarness({
      models: [{
        id: 'claude-haiku-4.5',
        efforts: [],
        protocols: ['chat-completions'],
        contextWindow: 200_000,
      }],
    });
    const result = await controller.run();
    expect(result.selection.endpoint).toBe('/chat/completions');
  });

  it('records a classified selection when the classifier reply is fenced', async () => {
    const classification = {
      labels: { task_type: 'analyze', scope: 'local', task_complexity: 'unknown' },
      mode: 'economy',
    };
    const { controller, calls, records } = createHarness({
      models: [{
        id: 'claude-haiku-4.5',
        efforts: [],
        protocols: ['chat-completions'],
        contextWindow: 200_000,
      }],
      executeResult: () => ({
        statusCode: 200,
        body: Buffer.from(JSON.stringify({
          choices: [{ message: { content: `\`\`\`json\n${JSON.stringify(classification)}\n\`\`\`` } }],
        })),
      }),
    });
    const result = await controller.run();

    expect(result.ok).toBe(true);
    expect(result.degradedClassification).toBe(false);
    expect(result.degradedReason).toBeUndefined();
    expect(calls.route[0].classification).toEqual(classification);
    expect(calls.execute).toHaveLength(1);
    expect(records.find(record => record.stage === 'selection')).toMatchObject({
      degraded_classification: false,
      degraded_reason: null,
      classifier_attempts: 1,
      labels: classification.labels,
      mode: classification.mode,
      classifier_model: 'github-copilot/claude-haiku-4.5',
    });
  });

  it('keeps invalid_classifier_output for a fenced reply that is otherwise invalid', async () => {
    const { controller, calls, records } = createHarness({
      executeResult: () => ({
        statusCode: 200,
        body: classifierBody(`\`\`\`json\n${JSON.stringify(VALID_CLASSIFICATION)}\n\`\`\`\nDone.`),
      }),
    });
    const result = await controller.run();

    expect(result.ok).toBe(true);
    expect(result.degradedReason).toBe('invalid_classifier_output');
    expect(Object.hasOwn(calls.route[0], 'classification')).toBe(false);
    expect(records.find(record => record.stage === 'selection')).toMatchObject({
      degraded_classification: true,
      degraded_reason: 'invalid_classifier_output',
      classifier_attempts: 1,
      labels: null,
      mode: null,
      classifier_model: null,
    });
  });

  it('runs the decision at most once', async () => {
    const { controller, planner } = createHarness();
    const first = controller.run();
    const second = controller.run();
    expect(first).toBe(second);
    await first;
    expect(planner.route).toHaveBeenCalledTimes(1);
  });

  it('records the successful retry classifier and the full ordered routing ranking', async () => {
    const { controller, records } = createHarness({
      models: [
        { id: 'a-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
        { id: 'b-test', efforts: ['high'], protocols: ['responses'], contextWindow: 128_000 },
      ],
      executeResult: attempt => attempt === 1
        ? { statusCode: 503, body: Buffer.from('{}') }
        : { statusCode: 200, body: classifierBody(JSON.stringify(VALID_CLASSIFICATION)) },
      planner: {
        route: jest.fn(async request => ({
          ranked_choices: request.models.slice().reverse().map(({ id, model, effort }) => ({ id, model, effort })),
        })),
      },
    });
    const result = await controller.run();
    expect(result.ok).toBe(true);
    expect(records.find(record => record.stage === 'selection')).toMatchObject({
      classifier_attempts: 2,
      classifier_model: 'github-copilot/b-test',
      classifier_effort: 'high',
      ranked_choices: [
        { model: 'github-copilot/b-test', effort: 'high' },
        { model: 'github-copilot/a-test', effort: 'low' },
      ],
    });
  });

  it.each(['success', 'degraded', 'failure', 'unwritable'])('handles real controller %s logs without task or classifier text', async scenario => {
    const fs = require('fs');
    const path = require('path');
    const { createRoutingObserver } = require('./routing-runtime');
    const directory = fs.mkdtempSync(path.join(require('os').tmpdir(), 'awf-routing-controller-log-'));
    const saved = process.env.AWF_TOKEN_LOG_DIR;
    process.env.AWF_TOKEN_LOG_DIR = directory;
    try {
      if (scenario === 'unwritable') {
        process.env.AWF_TOKEN_LOG_DIR = path.join(directory, 'not-a-directory');
        fs.writeFileSync(process.env.AWF_TOKEN_LOG_DIR, '');
      }
      const { controller } = createHarness({
        ...(scenario === 'degraded' ? {
          executeResult: () => ({ statusCode: 200, body: classifierBody('private invalid output') }),
        } : {}),
        ...(scenario === 'failure' ? {
          checkBeforePrimary: () => { throw createRoutingError('ai_credits_limit_exceeded', 'Budget exhausted'); },
        } : {}),
        dependencies: { observer: createRoutingObserver(jest.fn()) },
      });
      const result = await controller.run();
      if (scenario === 'unwritable') {
        expect(result.ok).toBe(true);
        expect(result.selection.wire_model).toBe('gpt-test');
        return;
      }
      const text = fs.readFileSync(path.join(directory, 'model-routing.jsonl'), 'utf8');
      const records = text.trim().split('\n').map(line => JSON.parse(line));
      expect(records[0]).toMatchObject({ stage: 'classification', attempt: 1 });
      if (scenario === 'failure') {
        expect(result.ok).toBe(false);
        expect(records.at(-1)).toMatchObject({ stage: 'failure', code: 'ai_credits_limit_exceeded' });
      } else {
        expect(result.ok).toBe(true);
        expect(records.at(-1)).toMatchObject({
          stage: 'selection', selected_model: result.selection.choice.model,
          degraded_classification: scenario === 'degraded',
        });
      }
      for (const privateText of ['add a test', 'classify the task', 'private invalid output']) {
        expect(text).not.toContain(privateText);
      }
    } finally {
      if (saved === undefined) delete process.env.AWF_TOKEN_LOG_DIR;
      else process.env.AWF_TOKEN_LOG_DIR = saved;
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('omits classification and records degradation for an invalid classifier answer without retrying', async () => {
    const { controller, calls, records } = createHarness({
      models: [
        { id: 'a-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
        { id: 'b-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
      ],
      executeResult: () => ({ statusCode: 200, body: classifierBody('not json') }),
    });
    const result = await controller.run();

    expect(result.ok).toBe(true);
    expect(calls.execute).toHaveLength(1);
    expect(Object.hasOwn(calls.route[0], 'classification')).toBe(false);
    expect(result.degradedClassification).toBe(true);
    expect(result.degradedReason).toBe('invalid_classifier_output');
    expect(records.find(record => record.stage === 'selection')).toMatchObject({
      labels: null,
      mode: null,
      classifier_model: null,
      classifier_effort: null,
      degraded_classification: true,
      degraded_reason: 'invalid_classifier_output',
      classifier_attempts: 1,
    });
  });

  it('gives the route call the objective, classification flag and validated selection for tracing', async () => {
    const { controller, planner, calls } = createHarness({
      models: [
        { id: 'a-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
        { id: 'b-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
      ],
    });
    await expect(controller.run()).resolves.toMatchObject({ ok: true });

    const { trace } = planner.route.mock.calls[0][1];
    expect(Object.isFrozen(trace)).toBe(true);
    expect(trace.attributes).toEqual({
      'gh_aw_router.goal': 'cost',
      'gh_aw_router.mode': 'balanced',
      'gh_aw_router.classification.present': true,
    });
    const offered = calls.route[0].models;
    expect(trace.describeResult({
      ranked_choices: [{ id: offered[1].id, model: offered[1].model, effort: offered[1].effort }],
    })).toEqual({
      'gh_aw_router.selected.model': 'github-copilot/b-test',
      'gh_aw_router.selected.effort': 'low',
    });
    expect(() => trace.describeResult({
      ranked_choices: [{ id: offered[0].id, model: 'github-copilot/not-offered', effort: 'low' }],
    })).toThrow(expect.objectContaining({ code: 'routing_contract_error' }));
    expect(() => trace.describeResult({ ranked_choices: [] })).toThrow();
  });

  it('marks a route call without classification for tracing', async () => {
    const { controller, planner } = createHarness({
      executeResult: () => ({ statusCode: 200, body: classifierBody('not json') }),
    });
    await expect(controller.run()).resolves.toMatchObject({ ok: true });
    expect(planner.route.mock.calls[0][1].trace.attributes['gh_aw_router.classification.present']).toBe(false);
    expect(planner.classify.mock.calls[0][1]).not.toHaveProperty('trace');
  });

  it('spends no classifier attempt on a capacity exclusion', async () => {
    const { controller, calls, records } = createHarness({
      models: [{ id: 'tiny-test', efforts: ['low'], protocols: ['responses'], contextWindow: 8 }],
    });
    const result = await controller.run();

    expect(result.ok).toBe(true);
    expect(calls.execute).toHaveLength(0);
    expect(result.degradedReason).toBe('classifier_capacity_exhausted');
    expect(records.find(record => record.stage === 'selection')).toMatchObject({
      classifier_attempts: 0,
      degraded_reason: 'classifier_capacity_exhausted',
    });
  });

  it('skips classification when context capacity is missing but retains the model for final routing', async () => {
    const { controller, calls, records } = createHarness({
      models: [{ id: 'unknown-capacity', efforts: ['low'], protocols: ['responses'] }],
    });
    const result = await controller.run();

    expect(result.ok).toBe(true);
    expect(calls.execute).toHaveLength(0);
    expect(calls.route[0].models).toEqual([
      expect.objectContaining({ model: 'github-copilot/unknown-capacity' }),
    ]);
    expect(result.degradedReason).toBe('classifier_capacity_exhausted');
    expect(records.find(record => record.stage === 'selection')).toMatchObject({
      classifier_attempts: 0,
      degraded_reason: 'classifier_capacity_exhausted',
    });
  });

  it('makes at most two classifier calls when the provider is unavailable', async () => {
    const { controller, calls, records } = createHarness({
      models: [
        { id: 'a-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
        { id: 'b-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
        { id: 'c-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
      ],
      executeResult: () => ({ statusCode: 503, body: Buffer.from('{}') }),
    });
    const result = await controller.run();

    expect(result.ok).toBe(true);
    expect(calls.execute).toHaveLength(CLASSIFIER_MAX_ATTEMPTS);
    expect(result.degradedReason).toBe('classifier_attempts_exhausted');
    expect(records.filter(record => record.stage === 'classification')).toHaveLength(2);
  });

  it('stops on a used-up run limit even though its blocked classifier calls do not', async () => {
    const { controller, calls } = createHarness({
      models: [
        { id: 'a-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
        { id: 'b-test', efforts: ['low'], protocols: ['responses'], contextWindow: 128_000 },
      ],
      executeResult: () => ({ statusCode: 403, body: Buffer.from('{}') }),
      checkBeforePrimary: () => { throw createRoutingError('ai_credits_limit_exceeded', 'budget exhausted'); },
    });
    const result = await controller.run();

    expect(result.ok).toBe(false);
    expect(result.failure).toEqual({
      schema: 'awf-routing-failure/v1',
      code: 'ai_credits_limit_exceeded',
      detail: 'budget exhausted',
      retryable: false,
    });
    expect(calls.execute).toHaveLength(CLASSIFIER_MAX_ATTEMPTS);
  });

  it.each([
    ['capabilities', createRoutingError('code_added_later', 'new failure'), 'code_added_later', null],
    ['classify', createRoutingError('code_added_later', 'new failure'), 'code_added_later', null],
    ['route', createRoutingError('code_added_later', 'new failure'), 'code_added_later', 'code_added_later'],
    ['route', Object.assign(new Error('unexpected'), { code: 'ENOENT' }),
      'routing_configuration_error', 'routing_configuration_error'],
  ])('still picks a model when %s fails with %s', async (step, error, fallbackReason, degradedReason) => {
    const { controller, records } = createHarness({ planner: { [step]: async () => { throw error; } } });
    const result = await controller.run();

    expect(result).toMatchObject({ ok: true, selection: { wire_model: 'gpt-test', selection_source: 'fallback' } });
    expect(records.at(-1)).toMatchObject({
      stage: 'selection', fallback_reason: fallbackReason, degraded_reason: degradedReason,
    });
  });

  it('falls back after one planner attempt when the router name cannot be resolved', async () => {
    let attempts = 0;
    const { controller, records } = createHarness({
      planner: {
        health: jest.fn(async () => {
          attempts++;
          throw Object.assign(new Error('getaddrinfo ENOTFOUND awf-router'), { code: 'ENOTFOUND' });
        }),
      },
    });
    const result = await controller.run();

    expect(attempts).toBe(1);
    expect(result.ok).toBe(true);
    expect(result.selection).toMatchObject({
      wire_model: 'gpt-test',
      selection_source: 'fallback',
      fallback_reason: 'routing_configuration_error',
      fallback_tier: 'unclassified',
    });
    expect(records.find(record => record.stage === 'selection')).toMatchObject({
      selection_source: 'fallback',
      fallback_reason: 'routing_configuration_error',
      fallback_tier: 'unclassified',
      router: null,
      ranked_choices: null,
    });
  });

  it('falls back when the router returns 422 no_route for an eligible pool', async () => {
    const { controller, records } = createHarness({
      planner: {
        route: jest.fn(async () => {
          throw Object.assign(new Error('no route'), { statusCode: 422, body: { code: 'no_route' } });
        }),
      },
    });
    const result = await controller.run();

    expect(result.ok).toBe(true);
    expect(result.selection).toMatchObject({
      wire_model: 'gpt-test',
      selection_source: 'fallback',
      fallback_reason: 'no_route',
      fallback_tier: 'unclassified',
    });
    expect(Object.isFrozen(result.selection)).toBe(true);
    expect(records.find(record => record.stage === 'selection')).toMatchObject({
      selection_source: 'fallback',
      fallback_reason: 'no_route',
      ranked_choices: null,
    });
  });

  it('falls back on an invalid router health response and still rejects a missing dependency', async () => {
    const unhealthy = createHarness({ planner: { health: jest.fn(async () => 200) } });
    await expect(unhealthy.controller.run()).resolves.toMatchObject({
      ok: true,
      selection: {
        selection_source: 'fallback',
        fallback_reason: 'routing_contract_error',
      },
    });

    const incomplete = createHarness({ dependencies: { executor: { execute: () => {} } } });
    await expect(incomplete.controller.run()).resolves.toMatchObject({
      ok: false,
      failure: { code: 'routing_configuration_error' },
    });
  });

  it('rejects a conversation which does not meet the router contract', async () => {
    const { controller, calls } = createHarness({ loadConversation: async () => [] });
    const result = await controller.run();
    expect(result.ok).toBe(false);
    expect(result.failure.code).toBe('routing_contract_error');
    expect(calls.classify).toHaveLength(0);
  });
});
