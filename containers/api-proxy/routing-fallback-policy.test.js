'use strict';

jest.mock('./catalogue-loader', () => ({ getCatalogueLoader: jest.fn() }));
jest.mock('./guards/max-model-multiplier-guard', () => ({ getModelMultiplierCapBlockState: jest.fn() }));

const { getCatalogueLoader } = require('./catalogue-loader');
const { getModelMultiplierCapBlockState } = require('./guards/max-model-multiplier-guard');
const {
  ROUTER_METADATA, createFallbackCandidates, createGuardedSelection, resolveRouterFallback, withinModelCap,
} = require('./routing-fallback-policy');
const { createRoutingError } = require('./routing-errors');


function harness() {
  const choices = ['a', 'b', 'c'].map(id => ({ id, model: `github-copilot/model-${id}`, effort: 'medium' }));
  const pool = {
    choices,
    byId: Object.fromEntries(choices.map(choice => [choice.id, {
      choice, wireModel: `model-${choice.id}`, provider: 'copilot', protocol: 'responses',
    }])),
  };
  const executor = { checkBeforePrimary: jest.fn(async () => {}) };
  const assertActive = jest.fn();
  const eligibilityRequest = { awfEligibility: {}, awfEligibilityScope: { provider: 'copilot' } };
  const phaseSignal = new AbortController().signal;
  const guards = createGuardedSelection({
    pool, executor, assertActive, eligibilityRequest,
    runPhase: operation => operation({ signal: phaseSignal }),
  });
  return { pool, choices, executor, guards, assertActive, eligibilityRequest, phaseSignal };
}

describe('routing fallback policy', () => {
  let capture;

  beforeEach(() => {
    jest.clearAllMocks();
    capture = jest.fn(() => ({ pinned: true }));
    getCatalogueLoader.mockReturnValue({ capture });
  });

  it.each(['router_unavailable', 'routing_timeout', 'provider_unavailable', 'code_added_later'])(
    'falls back from %s while the run is still active', code => {
      expect(resolveRouterFallback(createRoutingError(code, 'rejected'), { clock: { now: () => 1 }, deadline: 2 }))
        .toBe(code);
    },
  );

  it('falls back from an unexpected error without exposing its own code', () => {
    const untyped = Object.assign(new Error('unknown'), { code: 'ENOENT' });
    expect(resolveRouterFallback(untyped, { clock: { now: () => 1 }, deadline: 2 })).toBe('routing_configuration_error');
  });

  it('never falls back once the run is cancelled or out of time', () => {
    const error = createRoutingError('no_route', 'rejected');
    expect(() => resolveRouterFallback(error, { clock: { now: () => 2 }, deadline: 2 }))
      .toThrow(expect.objectContaining({ code: 'routing_timeout' }));
    expect(() => resolveRouterFallback(error, { signal: { aborted: true }, clock: { now: () => 2 }, deadline: 2 }))
      .toThrow(expect.objectContaining({ code: 'routing_cancelled' }));
  });

  it.each(['retired_model', 'provider_unavailable', 'code_added_later'])(
    'caches %s rejections and proceeds to the next choice', async code => {
    const { choices, executor, guards, assertActive } = harness();
    const error = createRoutingError(code, 'guard rejection');
    executor.checkBeforePrimary.mockRejectedValueOnce(error);
    const rejected = await guards.checkChoice(choices[0], ROUTER_METADATA);
    expect(rejected).toEqual({ ok: false, error });
    expect(await guards.checkChoice(choices[0], ROUTER_METADATA)).toBe(rejected);
    const winner = await guards.selectFirstPassing(choices.map(choice => ({ choice, metadata: ROUTER_METADATA })));
    expect(winner.choice).toBe(choices[1]);
    expect(executor.checkBeforePrimary).toHaveBeenCalledTimes(2);
    expect(assertActive).toHaveBeenCalledTimes(1);
    expect(guards.getFirstChoiceError()).toBe(error);
  });

  it('moves on after an unexpected guard error without exposing its own code', async () => {
    const { choices, executor, guards } = harness();
    executor.checkBeforePrimary.mockRejectedValueOnce(Object.assign(new Error('unknown'), { code: 'ENOENT' }));
    const winner = await guards.selectFirstPassing(choices.map(choice => ({ choice, metadata: ROUTER_METADATA })));
    expect(winner.choice).toBe(choices[1]);
    expect(guards.getFirstChoiceError()).toMatchObject({ code: 'routing_configuration_error' });
  });

  it('does not cache a rejection if cancellation or the deadline takes precedence', async () => {
    const { choices, executor, guards, assertActive } = harness();
    executor.checkBeforePrimary.mockRejectedValue(createRoutingError('retired_model', 'retired'));
    const timeout = createRoutingError('routing_timeout', 'deadline');
    assertActive.mockImplementation(() => { throw timeout; });
    await expect(guards.checkChoice(choices[0], ROUTER_METADATA)).rejects.toBe(timeout);
    expect(guards.getFirstChoiceError()).toBeNull();
    expect(guards.checkedChoices.size).toBe(0);
  });

  it('pins pricing and eligibility across checks, caches successes, and retains the first rejection', async () => {
    const { choices, executor, guards, eligibilityRequest, phaseSignal } = harness();
    expect(capture).not.toHaveBeenCalled();
    const firstError = createRoutingError('retired_model', 'first');
    executor.checkBeforePrimary
      .mockRejectedValueOnce(firstError)
      .mockRejectedValueOnce(createRoutingError('model_policy_violation', 'second'));
    await guards.checkChoice(choices[0], ROUTER_METADATA);
    await guards.checkChoice(choices[1], ROUTER_METADATA);
    const passed = await guards.checkChoice(choices[2], ROUTER_METADATA);
    expect(await guards.checkChoice(choices[2], { selectionSource: 'fallback' })).toBe(passed);
    expect(guards.getFirstChoiceError()).toBe(firstError);
    expect(capture).toHaveBeenCalledTimes(1);
    const requests = executor.checkBeforePrimary.mock.calls.map(([request]) => request);
    for (const request of requests) {
      expect(request.signal).toBe(phaseSignal);
      expect(request.awfEligibility).toBe(eligibilityRequest.awfEligibility);
      expect(request.awfEligibilityScope).toBe(eligibilityRequest.awfEligibilityScope);
      expect(request.awfCatalogue).toBe(guards.getPinnedPricingCatalogue());
      expect(request.awfPricingCache).toBe(requests[0].awfPricingCache);
    }
    expect(passed.selection.selection_source).toBe('router');
    const winner = await guards.selectFirstPassing(choices.map(choice => ({ choice, metadata: ROUTER_METADATA })));
    expect(winner).toEqual({ choice: passed.choice, selection: passed.selection });
    expect(executor.checkBeforePrimary).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['auto', { mode: 'robust' }, ['b', 'a', 'c']],
    ['auto', { mode: 'unknown' }, ['a', 'b', 'c']],
    ['auto', null, ['a', 'b', 'c']],
    ['balanced', { mode: 'robust' }, ['a', 'b', 'c']],
  ])('uses classification for auto fallback ordering only', (mode, classification, order) => {
    const { pool } = harness();
    const objective = { goal: 'cost', mode };
    const candidates = createFallbackCandidates(pool, {
      objective, classification, fallbackReason: 'no_route',
      codingTiers: { 'model-a': { tier: 'standard' }, 'model-b': { tier: 'premium' } },
    });
    expect(candidates.map(({ choice }) => choice.id)).toEqual(order);
    expect(candidates[0].metadata).toEqual({
      selectionSource: 'fallback', fallbackReason: 'no_route', fallbackTier: order[0] === 'a' ? 'standard' : 'premium',
    });
    expect(objective.mode).toBe(mode);
  });

  it('checks the multiplier cap against native wire IDs and providers', () => {
    const { pool, choices } = harness();
    getModelMultiplierCapBlockState.mockReturnValueOnce(null).mockReturnValueOnce({ blocked: true });
    expect(withinModelCap(choices[0], pool)).toBe(true);
    expect(withinModelCap(choices[1], pool)).toBe(false);
    expect(getModelMultiplierCapBlockState.mock.calls).toEqual([['model-a', 'copilot'], ['model-b', 'copilot']]);
  });
});
