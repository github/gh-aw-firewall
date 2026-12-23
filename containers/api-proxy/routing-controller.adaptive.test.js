'use strict';

const { MAX_SUMMARY_BYTES } = require('./adaptive-select');
const { ROUTING_BOOTSTRAP_TIMEOUT_MS } = require('./routing-controller');
const { createRoutingError } = require('./routing-errors');
const {
  VALID_CLASSIFICATION,
  classifierBody,
  rankFixture,
  replayRank,
} = require('./routing-controller.helpers');

describe('routing controller', () => {
  describe('adaptive selection', () => {
    const job = Object.freeze({ workflow: 'pr-sous-chef', run_id: '45000000812', attempt: 1 });
    const tokens = { input: 52000, cache_read: 410000, cache_write: 0, output: 14000, reasoning: null };
    // Per-token rates: B's tokens cost 28 credits; A costs twice as much per token and C 12/28 as much.
    const rates = { 'model-a': 2 * 28 / 29.8, 'model-b': 28 / 29.8, 'model-c': 12 / 29.8 };
    const priceRoute = (mapping, usage) => rates[mapping.wireModel] *
      (usage.input * 0.0002 + usage.cache_read * 0.00002 + usage.output * 0.0008);
    const discounted = count => Array.from({ length: count }, (_, k) => 0.98 ** k).reduce((a, b) => a + b, 0);
    const summary = (overrides = {}) => ({
      v: 2, workflow: job.workflow, run: { id: job.run_id, number: 812, attempt: 1 }, generation: '9f2c41d0',
      mode: 'live', scope: 'copilot/cost/shared', level: 'balanced',
      explore: { allowed: true, reason: 'clear', mode: 'queued', turn: true, in_flight: 0 },
      incumbent: 'github-copilot/model-b@high',
      pairs: [{
        pair: 'github-copilot/model-b@high', wins: discounted(40), losses: 0, runs: 40, credits: 28,
        model_credits: 28, bills: 40, tokens, tests: 0, last_ok: true,
      }],
      ...overrides,
    });
    const run = (adaptiveSummary, overrides = {}) => {
      const writeAdaptiveReceipt = jest.fn();
      const harness = replayRank({
        ...overrides,
        dependencies: {
          adaptive: { job: overrides.job || job, summary: adaptiveSummary },
          priceRoute,
          writeAdaptiveReceipt,
          ...overrides.dependencies,
        },
      });
      return { ...harness, writeAdaptiveReceipt };
    };

    it('tests the rival the evidence favours and records the receipt once the final guard accepts it', async () => {
      const { controller, calls, records, executor, writeAdaptiveReceipt } = run(summary());
      const result = await controller.run();
      expect(result.selection).toMatchObject({ choice: rankFixture.fullRank[4], wire_model: 'model-c' });
      expect(calls.checkBeforePrimary.map(call => call.selection)).toContainEqual(result.selection);
      const triedIds = calls.checkBeforePrimary.map(call => call.selection.choice.id);
      expect(new Set(triedIds).size).toBe(triedIds.length);
      expect(calls.classify).toHaveLength(1);
      expect(calls.route).toHaveLength(1);
      expect(records[1]).toMatchObject({ selected_model: 'github-copilot/model-c', selected_effort: 'medium' });
      expect(records[1].ranked_choices).toEqual(rankFixture.fullRank.map(({ model, effort }) => ({ model, effort })));
      expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      const receipt = writeAdaptiveReceipt.mock.calls[0][0];
      expect(receipt).toEqual(result.adaptiveReceipt);
      expect(receipt).toMatchObject({
        event: 'adaptive_selection', role: 'test', selected: 'github-copilot/model-c@medium',
        ordinary: 'github-copilot/model-a@low', reason: 'challenger_hopeful_clears_need',
        incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
        concurrency: { turn: true, in_flight: 0, capacity: 1 },
      });
      expect(receipt.costs['github-copilot/model-b@high']).toEqual({ credits: 28, basis: 'measured' });
      expect(receipt.costs['github-copilot/model-c@medium'].basis).toBe('estimated');
      expect(receipt.costs['github-copilot/model-c@medium'].credits).toBeCloseTo(12, 9);
      const lastGuardCall = executor.checkBeforePrimary.mock.invocationCallOrder.at(-1);
      expect(lastGuardCall).toBeLessThan(writeAdaptiveReceipt.mock.invocationCallOrder[0]);
    });

    it('keeps the ordinary pick in observe mode and reports what live mode would run', async () => {
      const observe = summary({
        mode: 'observe', incumbent: null,
        explore: { allowed: false, reason: 'observe', mode: 'queued', turn: true, in_flight: 0 },
      });
      const { controller, writeAdaptiveReceipt } = run(observe);
      const result = await controller.run();
      expect(result.selection.choice).toEqual(rankFixture.fullRank[0]);
      expect(writeAdaptiveReceipt.mock.calls[0][0]).toMatchObject({
        role: 'observe', selected: 'github-copilot/model-a@low', would: 'github-copilot/model-c@medium',
        reason: 'challenger_hopeful_clears_need',
      });
    });

    it.each([
      [null, 'summary_missing'],
      ['invalid', 'invalid_evidence'],
    ])('routes ordinarily with a visible reason when the summary is %s', async (adaptiveSummary, reason) => {
      const { controller, writeAdaptiveReceipt } = run(adaptiveSummary);
      const result = await controller.run();
      expect(result.selection.choice).toEqual(rankFixture.fullRank[0]);
      expect(writeAdaptiveReceipt.mock.calls[0][0]).toMatchObject({ role: 'ordinary', reason, concurrency: null });
    });

    it('preserves observe mode and its would counterfactual when rank #0 fails AWF_MAX_MODEL_MULTIPLIER', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env, AWF_MAX_MODEL_MULTIPLIER: '1', AWF_DEFAULT_MODEL_MULTIPLIER: '1',
        AWF_MODEL_MULTIPLIERS: JSON.stringify({ 'model-a': 3, 'model-b': 1, 'model-c': 0.33 }),
      });
      try {
        const checkBeforePrimary = require('./routing-provider-executor').createPrimaryAdmissionCheck();
        const withoutSummary = await replayRank({ config: { topK: 2 }, checkBeforePrimary }).controller.run();
        const observe = summary({
          mode: 'observe', incumbent: null,
          explore: { allowed: false, reason: 'observe', mode: 'queued', turn: true, in_flight: 0 },
        });
        const { controller, calls, executor, writeAdaptiveReceipt } = run(observe, {
          config: { topK: 2 },
          checkBeforePrimary,
        });
        const result = await controller.run();
        expect(result.ok).toBe(true);
        expect(result.selection).toEqual(withoutSummary.selection);
        expect(result.selection).toMatchObject({ wire_model: 'model-b', selection_source: 'router' });
        expect(result.routeOptions).toEqual({
          ordinaryPick: { model: 'github-copilot/model-b', effort: 'high' },
          options: [
            { model: 'github-copilot/model-b', effort: 'high' },
            { model: 'github-copilot/model-c', effort: 'medium' },
          ],
        });
        const triedIds = calls.checkBeforePrimary.map(call => call.selection.choice.id);
        expect(new Set(triedIds).size).toBe(triedIds.length);
        expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
        expect(result.adaptiveReceipt).toMatchObject({
          event: 'adaptive_selection',
          v: 2,
          mode: 'observe',
          role: 'observe',
          selected: 'github-copilot/model-b@high',
          ordinary: 'github-copilot/model-b@high',
          would: 'github-copilot/model-c@medium',
          incumbent: { before: null, after: null },
          concurrency: { turn: true, in_flight: 0, capacity: 1 },
          reason: 'challenger_hopeful_clears_need',
        });
        expect(writeAdaptiveReceipt.mock.calls[0][0]).toEqual(result.adaptiveReceipt);
        const lastGuardCall = executor.checkBeforePrimary.mock.invocationCallOrder.at(-1);
        expect(lastGuardCall).toBeLessThan(writeAdaptiveReceipt.mock.invocationCallOrder[0]);
      } finally {
        env.restore();
      }
    });

    it('preserves observe mode and its would counterfactual when rank #0 fails a non-cap per-model guard', async () => {
      const checkBeforePrimary = ({ selection }) => {
        if (selection.wire_model === 'model-a') {
          throw createRoutingError('pricing_resolution_error', 'unpriced');
        }
      };
      const withoutSummary = await replayRank({ config: { topK: 2 }, checkBeforePrimary }).controller.run();
      const observe = summary({
        mode: 'observe', incumbent: null,
        explore: { allowed: false, reason: 'observe', mode: 'queued', turn: true, in_flight: 0 },
      });
      const { controller, calls, executor, writeAdaptiveReceipt } = run(observe, {
        config: { topK: 2 },
        checkBeforePrimary,
      });
      const result = await controller.run();
      expect(result.ok).toBe(true);
      expect(result.selection).toEqual(withoutSummary.selection);
      expect(result.selection).toMatchObject({ wire_model: 'model-b', selection_source: 'router' });
      expect(result.routeOptions).toEqual({
        ordinaryPick: { model: 'github-copilot/model-b', effort: 'high' },
        options: [
          { model: 'github-copilot/model-b', effort: 'high' },
          { model: 'github-copilot/model-c', effort: 'medium' },
        ],
      });
      const triedIds = calls.checkBeforePrimary.map(call => call.selection.choice.id);
      expect(new Set(triedIds).size).toBe(triedIds.length);
      expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      expect(result.adaptiveReceipt).toMatchObject({
        event: 'adaptive_selection',
        v: 2,
        workflow: job.workflow,
        run: { id: job.run_id, attempt: job.attempt },
        generation: '9f2c41d0',
        mode: 'observe',
        scope: 'copilot/cost/shared',
        role: 'observe',
        explore_allowed: false,
        selected: 'github-copilot/model-b@high',
        ordinary: 'github-copilot/model-b@high',
        would: 'github-copilot/model-c@medium',
        incumbent: { before: null, after: null },
        concurrency: { turn: true, in_flight: 0, capacity: 1 },
        reason: 'challenger_hopeful_clears_need',
      });
      expect(writeAdaptiveReceipt.mock.calls[0][0]).toEqual(result.adaptiveReceipt);
      const lastGuardCall = executor.checkBeforePrimary.mock.invocationCallOrder.at(-1);
      expect(lastGuardCall).toBeLessThan(writeAdaptiveReceipt.mock.invocationCallOrder[0]);
    });

    it.each([
      ['retired_model', 'The selected model is retired'],
      ['model_policy_violation', 'The selected model is not permitted'],
      ['no_route', 'Model is ineligible for this harness'],
    ])('excludes a cheaper rival rejected by %s from observe-mode would and routeOptions', async (code, message) => {
      const checkBeforePrimary = ({ selection }) => {
        if (selection.wire_model === 'model-c') {
          throw createRoutingError(code, message);
        }
      };
      const observe = summary({
        mode: 'observe',
        explore: { allowed: false, reason: 'observe', mode: 'queued', turn: true, in_flight: 0 },
      });
      const { controller, writeAdaptiveReceipt } = run(observe, {
        config: { topK: 3 },
        checkBeforePrimary,
      });
      const result = await controller.run();
      expect(result.ok).toBe(true);
      expect(result.selection).toMatchObject({ choice: rankFixture.fullRank[0], wire_model: 'model-a' });
      expect(result.routeOptions).toEqual({
        ordinaryPick: rankFixture.ordinaryPick,
        options: [
          rankFixture.ordinaryPick,
          { model: 'github-copilot/model-b', effort: 'high' },
        ],
      });
      expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      expect(result.adaptiveReceipt).toMatchObject({
        role: 'observe',
        selected: 'github-copilot/model-a@low',
        ordinary: 'github-copilot/model-a@low',
        would: 'github-copilot/model-b@high',
        reason: 'no_challenger',
      });
    });

    it('excludes a guard-rejected live rival from selection instead of dropping the incumbent', async () => {
      const checkBeforePrimary = ({ selection }) => {
        if (selection.wire_model === 'model-c') {
          throw createRoutingError('model_policy_violation', 'The selected model is not permitted');
        }
      };
      const { controller, calls, executor, writeAdaptiveReceipt } = run(summary(), { checkBeforePrimary });
      const result = await controller.run();
      expect(result.ok).toBe(true);
      expect(result.selection).toMatchObject({
        choice: rankFixture.fullRank[3],
        wire_model: 'model-b',
        selection_source: 'router',
      });
      const triedIds = calls.checkBeforePrimary.map(call => call.selection.choice.id);
      expect(new Set(triedIds).size).toBe(triedIds.length);
      expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      expect(result.adaptiveReceipt).toMatchObject({
        event: 'adaptive_selection',
        v: 2,
        workflow: job.workflow,
        run: { id: job.run_id, attempt: job.attempt },
        generation: '9f2c41d0',
        mode: 'live',
        scope: 'copilot/cost/shared',
        role: 'serve',
        explore_allowed: true,
        selected: 'github-copilot/model-b@high',
        ordinary: 'github-copilot/model-a@low',
        would: null,
        incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
        concurrency: { turn: true, in_flight: 0, capacity: null },
        reason: 'no_challenger',
      });
      const lastGuardCall = executor.checkBeforePrimary.mock.invocationCallOrder.at(-1);
      expect(lastGuardCall).toBeLessThan(writeAdaptiveReceipt.mock.invocationCallOrder[0]);
    });

    it('serves a guard-passing provisional baseline when rank #0 fails AWF_MAX_MODEL_MULTIPLIER', async () => {
      const env = jest.replaceProperty(process, 'env', {
        ...process.env, AWF_MAX_MODEL_MULTIPLIER: '1', AWF_DEFAULT_MODEL_MULTIPLIER: '1',
        AWF_MODEL_MULTIPLIERS: JSON.stringify({ 'model-a': 3, 'model-b': 1, 'model-c': 0.33 }),
      });
      try {
        const checkBeforePrimary = require('./routing-provider-executor').createPrimaryAdmissionCheck();
        const allFailed = summary({
          incumbent: null,
          explore: { allowed: true, reason: 'clear', mode: 'queued', turn: false, in_flight: 0 },
          pairs: [
            {
              pair: 'github-copilot/model-b@high', wins: 0, losses: 3, runs: 3, credits: null,
              model_credits: null, bills: 0, tokens: null, tests: 1, last_ok: false,
            },
            {
              pair: 'github-copilot/model-c@medium', wins: 0, losses: 3, runs: 3, credits: null,
              model_credits: null, bills: 0, tokens: null, tests: 1, last_ok: false,
            },
          ],
        });
        const { controller, writeAdaptiveReceipt } = run(allFailed, { config: { topK: 2 }, checkBeforePrimary });
        const result = await controller.run();
        expect(result.ok).toBe(true);
        expect(result.selection).toMatchObject({ wire_model: 'model-b', selection_source: 'router' });
        expect(result.routeOptions).toEqual({
          ordinaryPick: { model: 'github-copilot/model-b', effort: 'high' },
          options: [
            { model: 'github-copilot/model-b', effort: 'high' },
            { model: 'github-copilot/model-c', effort: 'medium' },
          ],
        });
        expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
        expect(result.adaptiveReceipt).toMatchObject({
          role: 'serve',
          selected: 'github-copilot/model-b@high',
          ordinary: 'github-copilot/model-b@high',
          would: null,
          incumbent: { before: null, after: null },
          concurrency: { turn: false, in_flight: 0, capacity: 1 },
          reason: 'no_turn',
        });
      } finally {
        env.restore();
      }
    });

    it('uses only guard-passing choices for provisional baseline and challenger tests when rank #0 fails a non-cap guard', async () => {
      const checkBeforePrimary = ({ selection }) => {
        if (selection.wire_model === 'model-a') {
          throw createRoutingError('retired_model', 'The selected model is retired');
        }
      };
      const noTurnProvisional = summary({
        incumbent: null,
        explore: { allowed: true, reason: 'clear', mode: 'queued', turn: false, in_flight: 0 },
        pairs: [
          {
            pair: 'github-copilot/model-b@high', wins: 0, losses: 3, runs: 3, credits: null,
            model_credits: null, bills: 0, tokens: null, tests: 1, last_ok: false,
          },
          {
            pair: 'github-copilot/model-c@medium', wins: 0, losses: 3, runs: 3, credits: null,
            model_credits: null, bills: 0, tokens: null, tests: 1, last_ok: false,
          },
        ],
      });
      const fallbackToOrdinary = await run(noTurnProvisional, { checkBeforePrimary }).controller.run();
      expect(fallbackToOrdinary.ok).toBe(true);
      expect(fallbackToOrdinary.selection).toMatchObject({ wire_model: 'model-b', selection_source: 'router' });
      expect(fallbackToOrdinary.adaptiveReceipt).toMatchObject({
        role: 'serve',
        selected: 'github-copilot/model-b@high',
        ordinary: 'github-copilot/model-b@high',
        would: null,
        incumbent: { before: null, after: null },
        reason: 'no_turn',
      });

      const openTurnProvisional = summary({
        incumbent: 'github-copilot/model-a@low',
        explore: { allowed: true, reason: 'clear', mode: 'queued', turn: true, in_flight: 0 },
        pairs: [
          {
            pair: 'github-copilot/model-a@low', wins: 10, losses: 0, runs: 10, credits: 20,
            model_credits: 20, bills: 10, tokens, tests: 0, last_ok: true,
          },
          {
            pair: 'github-copilot/model-b@high', wins: 0, losses: 3, runs: 3, credits: null,
            model_credits: null, bills: 0, tokens: null, tests: 1, last_ok: false,
          },
          {
            pair: 'github-copilot/model-c@medium', wins: 0, losses: 3, runs: 3, credits: null,
            model_credits: null, bills: 0, tokens: null, tests: 1, last_ok: false,
          },
        ],
      });
      const testedNextPassing = await run(openTurnProvisional, { checkBeforePrimary }).controller.run();
      expect(testedNextPassing.ok).toBe(true);
      expect(testedNextPassing.selection).toMatchObject({ wire_model: 'model-c', selection_source: 'router' });
      expect(testedNextPassing.adaptiveReceipt).toMatchObject({
        role: 'test',
        selected: 'github-copilot/model-c@medium',
        ordinary: 'github-copilot/model-b@high',
        would: null,
        incumbent: { before: 'github-copilot/model-a@low', after: 'github-copilot/model-a@low' },
        concurrency: { turn: true, in_flight: 0, capacity: 1 },
        reason: 'challenger_hopeful_clears_need',
      });
    });

    it('moves on to the fallback pool with selection_rejected when every router choice is rejected by per-model guards', async () => {
      const checkBeforePrimary = ({ selection }) => {
        if (selection.wire_model !== 'model-b') {
          throw createRoutingError('pricing_resolution_error', 'unpriced');
        }
      };
      const partialRank = [rankFixture.fullRank[0], rankFixture.fullRank[4]];
      const { controller, calls, executor, writeAdaptiveReceipt } = run(summary(), {
        routeResponse: () => ({ ranked_choices: partialRank }),
        checkBeforePrimary,
      });
      const result = await controller.run();
      expect(result.ok).toBe(true);
      expect(result.selection).toMatchObject({
        wire_model: 'model-b',
        selection_source: 'fallback',
        fallback_reason: 'pricing_resolution_error',
      });
      const triedIds = calls.checkBeforePrimary.map(call => call.selection.choice.id);
      expect(new Set(triedIds).size).toBe(triedIds.length);
      expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      expect(result.adaptiveReceipt).toMatchObject({
        role: 'ordinary',
        reason: 'selection_rejected',
        selected: 'github-copilot/model-b@high',
        ordinary: 'github-copilot/model-b@high',
        would: null,
        incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
        costs: {},
        concurrency: { turn: true, in_flight: 0, capacity: null },
      });
      const lastGuardCall = executor.checkBeforePrimary.mock.invocationCallOrder.at(-1);
      expect(lastGuardCall).toBeLessThan(writeAdaptiveReceipt.mock.invocationCallOrder[0]);
    });

    it('writes no receipt without opt-in', async () => {
      const writeAdaptiveReceipt = jest.fn();
      const { controller } = replayRank({ dependencies: { writeAdaptiveReceipt } });
      const result = await controller.run();
      expect(result).not.toHaveProperty('adaptiveReceipt');
      expect(writeAdaptiveReceipt).not.toHaveBeenCalled();
    });

    it.each([
      [
        '422 no_route',
        { planner: { route: async () => { throw { statusCode: 422, body: { code: 'no_route' } }; } } },
        'no_route',
      ],
      [
        'unavailable router',
        {
          planner: { route: async () => { throw { statusCode: 503 }; } },
          dependencies: {
            clock: { now: () => 1_000, setTimer: () => 1, clearTimer: () => {}, sleep: async () => {} },
          },
        },
        'router_unavailable',
      ],
      [
        'router timeout',
        { planner: { route: async () => { throw createRoutingError('routing_timeout', 'Router phase timed out'); } } },
        'routing_timeout',
      ],
      [
        'invalid response',
        { routeResponse: () => ({ ranked_choices: [{ id: 'foreign', model: 'openai/model-b' }] }) },
        'routing_contract_error',
      ],
    ])('writes a router_fallback receipt when the router cannot choose (%s)', async (_label, overrides, fallbackReason) => {
      const { controller, executor, writeAdaptiveReceipt } = run(summary(), overrides);
      const result = await controller.run();
      expect(result).toMatchObject({
        ok: true,
        selection: {
          selection_source: 'fallback',
          fallback_reason: fallbackReason,
        },
      });
      const expectedPair = `github-copilot/${result.selection.wire_model}@${result.selection.choice.effort}`;
      expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      expect(result.adaptiveReceipt).toEqual({
        event: 'adaptive_selection',
        v: 2,
        workflow: job.workflow,
        run: { id: job.run_id, attempt: job.attempt },
        generation: '9f2c41d0',
        mode: 'live',
        scope: 'copilot/cost/shared',
        role: 'ordinary',
        explore_allowed: true,
        selected: expectedPair,
        ordinary: expectedPair,
        would: null,
        incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
        costs: {},
        concurrency: { turn: true, in_flight: 0, capacity: null },
        reason: 'router_fallback',
      });
      expect(writeAdaptiveReceipt.mock.calls[0][0]).toEqual(result.adaptiveReceipt);
      const lastGuardCall = executor.checkBeforePrimary.mock.invocationCallOrder.at(-1);
      expect(lastGuardCall).toBeLessThan(writeAdaptiveReceipt.mock.invocationCallOrder[0]);
    });

    it('sets explore_allowed false on a rerun router_fallback receipt', async () => {
      const rerunJob = Object.freeze({ workflow: job.workflow, run_id: job.run_id, attempt: 2 });
      const rerunSummary = summary({ run: { id: job.run_id, number: 812, attempt: 2 } });
      const { controller, writeAdaptiveReceipt } = run(rerunSummary, {
        job: rerunJob,
        planner: { route: async () => { throw { statusCode: 422, body: { code: 'no_route' } }; } },
      });
      const result = await controller.run();
      expect(result.ok).toBe(true);
      expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      expect(result.adaptiveReceipt).toMatchObject({
        run: { id: job.run_id, attempt: 2 },
        role: 'ordinary',
        explore_allowed: false,
        reason: 'router_fallback',
      });
    });

    it.each([
      [null, 'summary_missing'],
      ['invalid', 'invalid_evidence'],
    ])('names the winning pair on a %s receipt after router failure or rejected first choice', async (adaptiveSummary, reason) => {
      const routerFail = { planner: { route: async () => { throw { statusCode: 422, body: { code: 'no_route' } }; } } };
      const plainFallback = await replayRank(routerFail).controller.run();
      const fallbackRun = run(adaptiveSummary, routerFail);
      const fallbackResult = await fallbackRun.controller.run();
      expect(fallbackResult.ok).toBe(true);
      expect(fallbackResult.selection).toEqual(plainFallback.selection);
      const fallbackPair = `github-copilot/${fallbackResult.selection.wire_model}@${fallbackResult.selection.choice.effort}`;
      expect(fallbackRun.writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      expect(fallbackResult.adaptiveReceipt).toMatchObject({
        mode: null,
        role: 'ordinary',
        explore_allowed: false,
        selected: fallbackPair,
        ordinary: fallbackPair,
        would: null,
        incumbent: null,
        costs: {},
        concurrency: null,
        reason,
      });
      expect(fallbackRun.executor.checkBeforePrimary.mock.invocationCallOrder.at(-1))
        .toBeLessThan(fallbackRun.writeAdaptiveReceipt.mock.invocationCallOrder[0]);

      const rejectFirst = {
        checkBeforePrimary: ({ selection }) => {
          if (selection.wire_model === 'model-a') {
            throw createRoutingError('pricing_resolution_error', 'unpriced');
          }
        },
      };
      const plainNext = await replayRank(rejectFirst).controller.run();
      const nextRun = run(adaptiveSummary, rejectFirst);
      const nextResult = await nextRun.controller.run();
      expect(nextResult.ok).toBe(true);
      expect(nextResult.selection).toEqual(plainNext.selection);
      expect(nextRun.writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      expect(nextResult.adaptiveReceipt).toMatchObject({
        mode: null,
        role: 'ordinary',
        explore_allowed: false,
        selected: 'github-copilot/model-b@high',
        ordinary: 'github-copilot/model-b@high',
        would: null,
        incumbent: null,
        costs: {},
        concurrency: null,
        reason,
      });
      expect(nextRun.executor.checkBeforePrimary.mock.invocationCallOrder.at(-1))
        .toBeLessThan(nextRun.writeAdaptiveReceipt.mock.invocationCallOrder[0]);
    });

    it('accepts a legacy summary with an unrelated non-incumbent pair whose model_credits exceeds credits', async () => {
      const base = summary();
      const legacySummary = summary({
        pairs: [
          ...base.pairs,
          {
            pair: 'github-copilot/legacy-model@high',
            wins: 1.98,
            losses: 0,
            runs: 2,
            credits: 10,
            model_credits: 28,
            bills: 2,
            tokens,
            tests: 0,
            last_ok: true,
          },
        ],
      });
      const { controller, writeAdaptiveReceipt } = run(legacySummary);
      const result = await controller.run();
      expect(result.ok).toBe(true);
      expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
      expect(result.adaptiveReceipt).toMatchObject({
        event: 'adaptive_selection',
        v: 2,
        workflow: job.workflow,
        run: { id: job.run_id, attempt: job.attempt },
        generation: '9f2c41d0',
        mode: 'live',
        scope: 'copilot/cost/shared',
        explore_allowed: true,
        role: 'test',
        selected: 'github-copilot/model-c@medium',
        ordinary: 'github-copilot/model-a@low',
        incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
        concurrency: { turn: true, in_flight: 0, capacity: 1 },
        reason: 'challenger_hopeful_clears_need',
      });
      expect(result.adaptiveReceipt.costs['github-copilot/model-b@high']).toEqual({ credits: 28, basis: 'measured' });
      expect(result.adaptiveReceipt.costs['github-copilot/model-c@medium'].basis).toBe('estimated');
      expect(result.adaptiveReceipt.costs['github-copilot/model-c@medium'].credits).toBeCloseTo(12, 9);
    });

    it('clears binding fields on invalid_evidence receipts for malformed object summaries', async () => {
      const malformed = summary({ v: 1 });
      const normalRun = run(malformed);
      const normalResult = await normalRun.controller.run();
      expect(normalResult.ok).toBe(true);
      expect(normalResult.adaptiveReceipt).toMatchObject({
        generation: null,
        mode: null,
        scope: null,
        role: 'ordinary',
        explore_allowed: false,
        selected: 'github-copilot/model-a@low',
        ordinary: 'github-copilot/model-a@low',
        would: null,
        incumbent: null,
        costs: {},
        concurrency: null,
        reason: 'invalid_evidence',
      });

      const fallbackRun = run(malformed, {
        planner: { route: async () => { throw { statusCode: 422, body: { code: 'no_route' } }; } },
      });
      const fallbackResult = await fallbackRun.controller.run();
      expect(fallbackResult.ok).toBe(true);
      const fallbackPair = `github-copilot/${fallbackResult.selection.wire_model}@${fallbackResult.selection.choice.effort}`;
      expect(fallbackResult.adaptiveReceipt).toMatchObject({
        generation: null,
        mode: null,
        scope: null,
        role: 'ordinary',
        explore_allowed: false,
        selected: fallbackPair,
        ordinary: fallbackPair,
        would: null,
        incumbent: null,
        costs: {},
        concurrency: null,
        reason: 'invalid_evidence',
      });
    });

    it('runs the ordinary pick when adaptive selection fails after every pair was checked', async () => {
      const { controller, calls, records, writeAdaptiveReceipt } = run(summary(), {
        checkBeforePrimary: ({ selection }) => {
          if (selection.choice.id === rankFixture.fullRank[0].id) throw createRoutingError('retired_model', 'retired');
        },
        dependencies: { priceRoute: () => { throw new Error('unexpected'); } },
      });
      const result = await controller.run();
      const ordinary = rankFixture.fullRank[1];
      expect(result.selection).toMatchObject({ choice: ordinary, selection_source: 'router', fallback_reason: null });
      expect(calls.checkBeforePrimary).toHaveLength(rankFixture.fullRank.length);
      expect(records.at(-1)).toMatchObject({ stage: 'selection', selected_id: ordinary.id });
      expect(writeAdaptiveReceipt.mock.calls).toEqual([[expect.objectContaining({
        role: 'ordinary', reason: 'selection_rejected',
        selected: `${ordinary.model}@${ordinary.effort}`, ordinary: `${ordinary.model}@${ordinary.effort}`,
      })]]);
    });

    it('fails without a receipt when a used-up limit or per-model guards reject every pair', async () => {
      const budgetRun = run(summary(), {
        checkBeforePrimary: () => { throw createRoutingError('ai_credits_limit_exceeded', 'Budget exhausted'); },
      });
      const budgetResult = await budgetRun.controller.run();
      expect(budgetResult).toMatchObject({ ok: false, failure: { code: 'ai_credits_limit_exceeded' } });
      expect(budgetResult).not.toHaveProperty('adaptiveReceipt');
      expect(budgetRun.writeAdaptiveReceipt).not.toHaveBeenCalled();

      const allRejectedRun = run(summary(), {
        checkBeforePrimary: ({ selection }) => {
          if (selection.wire_model === 'model-a') {
            throw createRoutingError('model_policy_violation', 'blocked');
          }
          throw createRoutingError('pricing_resolution_error', 'unpriced');
        },
      });
      const allRejectedResult = await allRejectedRun.controller.run();
      expect(allRejectedResult).toMatchObject({ ok: false, failure: { code: 'model_policy_violation' } });
      expect(allRejectedResult).not.toHaveProperty('adaptiveReceipt');
      const triedIds = allRejectedRun.calls.checkBeforePrimary.map(call => call.selection.choice.id);
      expect(new Set(triedIds).size).toBe(triedIds.length);
      expect(allRejectedRun.writeAdaptiveReceipt).not.toHaveBeenCalled();
    });

    it.each([
      ['cancellation', 'routing_cancelled'],
      ['deadline expiry', 'routing_timeout'],
    ])('fails without a receipt or selection when %s is queued during adaptive pricing', async (reason, code) => {
      let now = 1_000;
      const deadline = now + ROUTING_BOOTSTRAP_TIMEOUT_MS;
      const abortController = new AbortController();
      const events = [];
      let queued = false;
      const clock = {
        now: () => now,
        setTimer: () => 1,
        clearTimer: () => {},
        sleep: async () => {},
      };
      const pricing = jest.fn((mapping, usage) => {
        events.push('price');
        if (!queued) {
          queued = true;
          queueMicrotask(() => {
            events.push('inactive');
            if (reason === 'cancellation') abortController.abort();
            else now = deadline;
          });
        }
        return priceRoute(mapping, usage);
      });
      const { controller, calls, records, writeAdaptiveReceipt } = run(summary(), {
        checkBeforePrimary: () => { events.push('guard'); },
        dependencies: { clock, priceRoute: pricing },
      });

      const result = await controller.run({ signal: abortController.signal, jobDeadlineMs: deadline });

      expect(result).toMatchObject({ ok: false, failure: { code } });
      expect(result).not.toHaveProperty('adaptiveReceipt');
      expect(calls.checkBeforePrimary.length).toBeGreaterThan(0);
      expect(pricing).toHaveBeenCalled();
      expect(events.lastIndexOf('guard')).toBeLessThan(events.indexOf('price'));
      expect(events.lastIndexOf('price')).toBeLessThan(events.indexOf('inactive'));
      expect(writeAdaptiveReceipt).not.toHaveBeenCalled();
      expect(records.map(record => record.stage)).toEqual(['classification', 'failure']);
    });

    it('fails without a receipt when adaptive pricing crosses the overall deadline or is cancelled', async () => {
      let now = 1_000;
      const fakeClock = {
        now: () => now,
        setTimer: () => 1,
        clearTimer: () => {},
        sleep: async () => {},
      };
      const timedOutRun = run(summary(), {
        dependencies: {
          clock: fakeClock,
          priceRoute: (mapping, usage) => {
            now = 1_000 + ROUTING_BOOTSTRAP_TIMEOUT_MS;
            return priceRoute(mapping, usage);
          },
        },
      });
      const timedOutResult = await timedOutRun.controller.run();
      expect(timedOutResult).toMatchObject({ ok: false, failure: { code: 'routing_timeout' } });
      expect(timedOutResult).not.toHaveProperty('adaptiveReceipt');
      expect(timedOutRun.writeAdaptiveReceipt).not.toHaveBeenCalled();

      const abortController = new AbortController();
      const cancelledRun = run(summary(), {
        dependencies: {
          priceRoute: (mapping, usage) => {
            abortController.abort();
            return priceRoute(mapping, usage);
          },
        },
      });
      const cancelledResult = await cancelledRun.controller.run({ signal: abortController.signal });
      expect(cancelledResult).toMatchObject({ ok: false, failure: { code: 'routing_cancelled' } });
      expect(cancelledResult).not.toHaveProperty('adaptiveReceipt');
      expect(cancelledRun.writeAdaptiveReceipt).not.toHaveBeenCalled();

      let fallbackNow = 1_000;
      const fallbackClock = {
        now: () => fallbackNow,
        setTimer: () => 1,
        clearTimer: () => {},
        sleep: async () => {},
      };
      const partialRank = [rankFixture.fullRank[0], rankFixture.fullRank[4]];
      const fallbackTimedOutRun = run(summary(), {
        routeResponse: () => ({ ranked_choices: partialRank }),
        checkBeforePrimary: ({ selection }) => {
          if (selection.selection_source === 'router') {
            throw createRoutingError('pricing_resolution_error', 'unpriced');
          }
          fallbackNow = 1_000 + ROUTING_BOOTSTRAP_TIMEOUT_MS;
        },
        dependencies: { clock: fallbackClock },
      });
      const fallbackTimedOutResult = await fallbackTimedOutRun.controller.run();
      expect(fallbackTimedOutResult).toMatchObject({ ok: false, failure: { code: 'routing_timeout' } });
      expect(fallbackTimedOutResult).not.toHaveProperty('adaptiveReceipt');
      expect(fallbackTimedOutRun.writeAdaptiveReceipt).not.toHaveBeenCalled();

      let lastGuardNow = 1_000;
      const lastGuardClock = {
        now: () => lastGuardNow,
        setTimer: () => 1,
        clearTimer: () => {},
        sleep: async () => {},
      };
      const lastChoiceId = rankFixture.fullRank.at(-1).id;
      const lastGuardTimedOutRun = run(summary(), {
        checkBeforePrimary: ({ selection }) => {
          if (selection.choice.id === lastChoiceId) {
            lastGuardNow = 1_000 + ROUTING_BOOTSTRAP_TIMEOUT_MS;
          }
          throw createRoutingError('pricing_resolution_error', 'unpriced');
        },
        dependencies: { clock: lastGuardClock },
      });
      const lastGuardTimedOutResult = await lastGuardTimedOutRun.controller.run();
      expect(lastGuardTimedOutResult).toMatchObject({ ok: false, failure: { code: 'routing_timeout' } });
      expect(lastGuardTimedOutResult).not.toHaveProperty('adaptiveReceipt');
      expect(lastGuardTimedOutRun.writeAdaptiveReceipt).not.toHaveBeenCalled();
    });

    it('pins one pricing catalogue capture and caches model pricing across sibling efforts', async () => {
      const { getCatalogueLoader } = require('./catalogue-loader');
      const pricingResolution = require('./catalogue-contract/pricing-resolution');
      const { createAdaptivePrice } = require('./routing-runtime');
      const checkBeforePrimary = require('./routing-provider-executor').createPrimaryAdmissionCheck();
      const captureSpy = jest.spyOn(getCatalogueLoader(), 'capture');
      const resolveSpy = jest.spyOn(pricingResolution, 'resolvePricing');
      try {
        const { controller, calls } = run(summary(), {
          checkBeforePrimary,
          dependencies: { priceRoute: createAdaptivePrice() },
        });
        const result = await controller.run();
        expect(result.ok).toBe(true);
        expect(calls.checkBeforePrimary.length).toBe(rankFixture.fullRank.length);
        expect(captureSpy).toHaveBeenCalledTimes(1);
        const pinned = calls.checkBeforePrimary[0].awfCatalogue;
        const pricingCache = calls.checkBeforePrimary[0].awfPricingCache;
        expect(pricingCache).toBeInstanceOf(Map);
        expect(calls.checkBeforePrimary.every(call =>
          call.awfCatalogue === pinned && call.awfPricingCache === pricingCache)).toBe(true);
        // Three distinct models (model-a across 3 efforts, model-b, model-c): model-a is cached after its first effort.
        expect(pricingCache.size).toBe(3);
        const modelAResolutions = resolveSpy.mock.calls.filter(([req]) => req.identity?.key === 'copilot:model-a');
        expect(modelAResolutions.length).toBeLessThanOrEqual(3);
      } finally {
        captureSpy.mockRestore();
        resolveSpy.mockRestore();
      }
    });

    it('excludes guard-rejected choices from topK routeOptions under adaptive selection', async () => {
      const checkBeforePrimary = ({ selection }) => {
        if (selection.wire_model === 'model-a' || selection.wire_model === 'model-c') {
          throw createRoutingError('pricing_resolution_error', 'unpriced');
        }
      };
      const withSummary = await run(summary(), { config: { topK: 2 }, checkBeforePrimary }).controller.run();
      expect(withSummary.ok).toBe(true);
      expect(withSummary.selection).toMatchObject({ wire_model: 'model-b', selection_source: 'router' });
      expect(withSummary.routeOptions).toEqual({
        ordinaryPick: { model: 'github-copilot/model-b', effort: 'high' },
        options: [{ model: 'github-copilot/model-b', effort: 'high' }],
      });
      expect(withSummary.adaptiveReceipt).toMatchObject({
        role: 'serve',
        reason: 'no_challenger',
        selected: 'github-copilot/model-b@high',
        ordinary: 'github-copilot/model-b@high',
      });
    });

    describe('classifier-resolved auto level', () => {
      const autoConfig = { objective: { goal: 'cost', mode: 'auto' } };
      const withChallenger = (wins, losses, overrides = {}) => summary({
        level: 'auto',
        pairs: [
          ...summary().pairs,
          {
            pair: 'github-copilot/model-c@medium',
            wins,
            losses,
            runs: wins + losses,
            credits: null,
            model_credits: null,
            bills: 0,
            tokens: null,
            tests: 1,
            last_ok: true,
          },
        ],
        ...overrides,
      });
      const classifiedAs = mode => ({
        executeResult: () => ({
          statusCode: 200,
          body: classifierBody(JSON.stringify({ ...VALID_CLASSIFICATION, mode })),
        }),
      });
      const degradedClassifier = () => ({
        executeResult: () => ({ statusCode: 200, body: classifierBody('not json') }),
      });

      it.each([
        // With 10 wins / 1 loss (expected rate ~0.906, hopeful rate ~0.977):
        // - economy (100): C's expected score (~23.6) beats B's hopeful score (~28.1) -> switch incumbent to C.
        // - balanced (500): C's hopeful score (~24.1) beats B's hopeful score (~28.5) -> test C.
        // - robust (2500): C's hopeful score (~71.3) loses to B's hopeful score (~30.5) -> serve B.
        ['economy', 'serve', 'github-copilot/model-c@medium', 'incumbent_switched', 'github-copilot/model-c@medium'],
        ['balanced', 'test', 'github-copilot/model-c@medium', 'challenger_hopeful_clears_need', 'github-copilot/model-b@high'],
        ['robust', 'serve', 'github-copilot/model-b@high', 'no_challenger', 'github-copilot/model-b@high'],
      ])(
        'resolves level "auto" to classification.mode "%s" (%s -> %s)',
        async (classifiedMode, expectedRole, expectedPair, expectedReason, expectedIncumbentAfter) => {
          const inputSummary = Object.freeze(withChallenger(10, 1));
          const { controller, writeAdaptiveReceipt } = run(inputSummary, {
            config: autoConfig,
            ...classifiedAs(classifiedMode),
          });
          const result = await controller.run();
          expect(result.ok).toBe(true);
          expect(inputSummary.level).toBe('auto');
          expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
          expect(result.adaptiveReceipt).toMatchObject({
            generation: '9f2c41d0',
            mode: 'live',
            scope: 'copilot/cost/shared',
            role: expectedRole,
            selected: expectedPair,
            ordinary: 'github-copilot/model-a@low',
            would: null,
            incumbent: { before: 'github-copilot/model-b@high', after: expectedIncumbentAfter },
            reason: expectedReason,
          });
        },
      );

      it.each([
        ['degraded (null)', degradedClassifier, true],
        ['unknown', () => classifiedAs('unknown'), false],
      ])(
        'falls back to "balanced" when objective.mode is "auto" and classification is %s',
        async (_label, classifierOverrides, expectDegraded) => {
          // On 10W/1L, only balanced (500) tests C; economy switches incumbent and robust serves B.
          const { controller, writeAdaptiveReceipt } = run(withChallenger(10, 1), {
            config: autoConfig,
            ...classifierOverrides(),
          });
          const result = await controller.run();
          expect(result.ok).toBe(true);
          expect(result.degradedClassification).toBe(expectDegraded);
          expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
          expect(result.adaptiveReceipt).toMatchObject({
            generation: '9f2c41d0',
            mode: 'live',
            scope: 'copilot/cost/shared',
            role: 'test',
            selected: 'github-copilot/model-c@medium',
            ordinary: 'github-copilot/model-a@low',
            would: null,
            incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
            reason: 'challenger_hopeful_clears_need',
          });
        },
      );

      it.each(['economy', 'balanced', 'robust'])(
        'rejects level "auto" as invalid_evidence when objective.mode is fixed (%s)',
        async fixedMode => {
          const { controller, writeAdaptiveReceipt } = run(summary({ level: 'auto' }), {
            config: { objective: { goal: 'cost', mode: fixedMode } },
            ...classifiedAs(fixedMode),
          });
          const result = await controller.run();
          expect(result.ok).toBe(true);
          expect(result.selection.choice).toEqual(rankFixture.fullRank[0]);
          expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
          expect(result.adaptiveReceipt).toMatchObject({
            generation: null,
            mode: null,
            scope: null,
            role: 'ordinary',
            explore_allowed: false,
            selected: 'github-copilot/model-a@low',
            ordinary: 'github-copilot/model-a@low',
            would: null,
            incumbent: null,
            costs: {},
            concurrency: null,
            reason: 'invalid_evidence',
          });
        },
      );

      it('writes a router_fallback receipt rather than invalid_evidence for level "auto" when routing falls back', async () => {
        const { controller, writeAdaptiveReceipt } = run(summary({ level: 'auto' }), {
          config: autoConfig,
          planner: { route: async () => { throw { statusCode: 422, body: { code: 'no_route' } }; } },
        });
        const result = await controller.run();
        expect(result.ok).toBe(true);
        expect(result.selection.selection_source).toBe('fallback');
        expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
        expect(result.adaptiveReceipt).toMatchObject({
          generation: '9f2c41d0',
          mode: 'live',
          scope: 'copilot/cost/shared',
          role: 'ordinary',
          explore_allowed: true,
          incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
          concurrency: { turn: true, in_flight: 0, capacity: null },
          reason: 'router_fallback',
        });
      });

      it('enforces the 16 KiB limit against the staged summary rather than the resolved level string length', async () => {
        const sizedAutoSummary = targetBytes => {
          const base = summary({ level: 'auto', generation: '' });
          const pad = targetBytes - Buffer.byteLength(JSON.stringify(base), 'utf8');
          expect(pad).toBeGreaterThanOrEqual(0);
          const sized = { ...base, generation: 'g'.repeat(pad) };
          expect(Buffer.byteLength(JSON.stringify(sized), 'utf8')).toBe(targetBytes);
          return sized;
        };

        // 16,384 bytes staged stays valid even when "auto" (4B) resolves to "balanced" (8B).
        const atLimit = sizedAutoSummary(MAX_SUMMARY_BYTES);
        for (const classifierOverrides of [classifiedAs('balanced'), degradedClassifier()]) {
          const { controller, writeAdaptiveReceipt } = run(atLimit, {
            config: autoConfig,
            ...classifierOverrides,
          });
          const result = await controller.run();
          expect(result.ok).toBe(true);
          expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
          expect(result.adaptiveReceipt).toMatchObject({
            role: 'test',
            selected: 'github-copilot/model-c@medium',
            reason: 'challenger_hopeful_clears_need',
          });
        }

        // 16,385 bytes staged is rejected regardless of resolved level.
        const overLimit = sizedAutoSummary(MAX_SUMMARY_BYTES + 1);
        const { controller, writeAdaptiveReceipt } = run(overLimit, {
          config: autoConfig,
          ...classifiedAs('robust'),
        });
        const overResult = await controller.run();
        expect(overResult.ok).toBe(true);
        expect(writeAdaptiveReceipt).toHaveBeenCalledTimes(1);
        expect(overResult.adaptiveReceipt).toMatchObject({
          generation: null,
          mode: null,
          scope: null,
          role: 'ordinary',
          selected: 'github-copilot/model-a@low',
          reason: 'invalid_evidence',
        });
      });
    });
  });
});
