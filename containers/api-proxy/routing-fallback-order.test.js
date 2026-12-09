'use strict';

const {
  DEFAULT_CODING_TIERS,
  DEFAULT_TIER_ORDER,
  ECONOMY_TIER_ORDER,
  ROBUST_TIER_ORDER,
  orderFallbackChoices,
  orderTierModels,
  selectFallbackEffort,
  toLookupId,
} = require('./routing-fallback-order');

const EIGHT_MODEL_FIXTURE = Object.freeze([
  { wireModel: 'std-dated', efforts: ['low', 'medium', 'high'], tier: 'standard', releaseDate: '2026-10-01' },
  { wireModel: 'prem-dated', efforts: ['low', 'medium', 'high'], tier: 'premium', releaseDate: '2026-10-15' },
  { wireModel: 'light-dated', efforts: ['low', 'medium'], tier: 'lightweight', releaseDate: '2026-11-01' },
  { wireModel: 'other-dated', efforts: ['medium'], tier: 'none', releaseDate: '2026-11-10' },
  { wireModel: 'unclass-dated', efforts: ['low', 'medium'], tier: undefined, releaseDate: '2026-11-05' },
  { wireModel: 'std-undated', efforts: ['medium'], tier: 'standard', releaseDate: undefined },
  { wireModel: 'claude-effortless', efforts: [], tier: 'lightweight', vendor: 'anthropic', releaseDate: '2025-10-15' },
  // Same tier and release date as std-dated, and no medium effort: breaks ties by exact wire ID and picks high.
  { wireModel: 'alpha-no-medium', efforts: ['low', 'high'], tier: 'standard', releaseDate: '2026-10-01' },
]);

function expectedVendorBucket(vendor) {
  if (vendor === 'openai' || vendor === 'anthropic') return 0;
  if (vendor === 'google') return 1;
  return 2;
}

const FIXTURE_CODING_TIERS = Object.freeze(
  Object.fromEntries(
    EIGHT_MODEL_FIXTURE
      .filter(model => model.tier !== undefined || model.releaseDate !== undefined || model.vendor !== undefined)
      .map(model => [
        toLookupId(model.wireModel, 'copilot'),
        {
          ...(model.tier !== undefined ? { tier: model.tier } : {}),
          ...(model.releaseDate !== undefined ? { releaseDate: model.releaseDate } : {}),
          ...(model.vendor !== undefined ? { vendor: model.vendor } : {}),
        },
      ]),
  ),
);

function buildPoolForSubset(models) {
  const choices = [];
  const byId = Object.create(null);
  let seq = 1;
  for (const model of models) {
    const efforts = model.efforts.length === 0 ? [undefined] : model.efforts;
    for (const effort of efforts) {
      const id = `choice-${String(seq++).padStart(4, '0')}`;
      const choice = Object.freeze({
        id,
        model: `github-copilot/${model.wireModel}`,
        ...(effort === undefined ? {} : { effort }),
      });
      choices.push(choice);
      byId[id] = Object.freeze({
        choice,
        provider: 'copilot',
        wireModel: model.wireModel,
        ...(effort === undefined ? {} : { effort }),
        protocol: effort === undefined ? 'chat-completions' : 'responses',
      });
    }
  }
  return Object.freeze({ choices: Object.freeze(choices), byId: Object.freeze(byId) });
}

function expectedEffortFor(efforts) {
  if (efforts.length === 0) return undefined;
  if (efforts.includes('medium')) return 'medium';
  const ladder = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const med = ladder.indexOf('medium');
  return [...efforts].sort((a, b) => {
    const da = Math.abs(ladder.indexOf(a) - med);
    const db = Math.abs(ladder.indexOf(b) - med);
    if (da !== db) return da - db;
    return ladder.indexOf(b) - ladder.indexOf(a);
  })[0];
}

describe('routing fallback order', () => {
  it('exhaustively orders every subset of the 8-model fixture under balanced, economy, and robust objectives', () => {
    const count = EIGHT_MODEL_FIXTURE.length;
    const totalSubsets = 1 << count;
    const byWireModel = new Map(EIGHT_MODEL_FIXTURE.map(model => [model.wireModel, model]));

    for (const mode of ['balanced', 'economy', 'robust']) {
      const tierOrder = mode === 'robust'
        ? ROBUST_TIER_ORDER
        : (mode === 'economy' ? ECONOMY_TIER_ORDER : DEFAULT_TIER_ORDER);
      const tierRank = new Map(tierOrder.map((tier, index) => [tier, index]));

      for (let mask = 0; mask < totalSubsets; mask++) {
        const subset = EIGHT_MODEL_FIXTURE.filter((_, bit) => (mask & (1 << bit)) !== 0);
        const forwardPool = buildPoolForSubset(subset);
        const reversedPool = buildPoolForSubset([...subset].reverse());

        const forward = orderFallbackChoices(forwardPool, {
          codingTiers: FIXTURE_CODING_TIERS,
          objective: { goal: 'cost', mode },
        });
        const reversed = orderFallbackChoices(reversedPool, {
          codingTiers: FIXTURE_CODING_TIERS,
          objective: { goal: 'cost', mode },
        });
        const repeat = orderFallbackChoices(forwardPool, {
          codingTiers: FIXTURE_CODING_TIERS,
          objective: { goal: 'cost', mode },
        });

        // Deterministic and invariant under reversed input order.
        const project = list => list.map(({ wireModel, tier, vendorBucket, releaseDate, choice }) => ({
          wireModel,
          tier,
          vendorBucket,
          releaseDate,
          effort: choice.effort,
        }));
        expect(project(forward)).toEqual(project(repeat));
        expect(project(forward)).toEqual(project(reversed));

        // Output is a permutation of the subset's models with the right effort per model.
        expect(forward.map(entry => entry.wireModel).sort())
          .toEqual(subset.map(model => model.wireModel).sort());

        for (const entry of forward) {
          const spec = byWireModel.get(entry.wireModel);
          expect(entry.tier).toBe(spec.tier ?? 'unclassified');
          expect(entry.vendorBucket).toBe(expectedVendorBucket(spec.vendor));
          expect(entry.releaseDate).toBe(spec.releaseDate ?? null);
          expect(entry.choice.effort).toBe(expectedEffortFor(spec.efforts));
        }

        // Pairwise order: tier, vendor bucket, newest release date, then exact wire ID.
        for (let i = 1; i < forward.length; i++) {
          const prev = forward[i - 1];
          const curr = forward[i];
          const prevTier = tierRank.get(prev.tier);
          const currTier = tierRank.get(curr.tier);
          expect(prevTier).toBeLessThanOrEqual(currTier);
          if (prevTier !== currTier) continue;
          expect(prev.vendorBucket).toBeLessThanOrEqual(curr.vendorBucket);
          if (prev.vendorBucket !== curr.vendorBucket) continue;
          if (prev.releaseDate === null) {
            expect(curr.releaseDate).toBeNull();
          } else if (curr.releaseDate !== null) {
            expect(prev.releaseDate >= curr.releaseDate).toBe(true);
          }
          if (prev.releaseDate === curr.releaseDate) {
            expect(prev.wireModel < curr.wireModel).toBe(true);
          }
        }
      }
    }
  });

  test.each([
    [['low', 'medium', 'high', 'xhigh'], 'medium'],
    [['low', 'high'], 'high'],
    [['low', 'xhigh'], 'low'],
    [['none', 'low'], 'low'],
    [['high', 'xhigh', 'max'], 'high'],
    [['minimal', 'xhigh'], 'xhigh'],
    [['none', 'max'], 'max'],
    [[], undefined],
  ])('selects fallback effort for %p -> %p', (efforts, expected) => {
    expect(selectFallbackEffort(efforts)).toBe(expected);
  });

  it('orders GPT-6.2 Sol before GPT-6.2 Astra on the same date, reversing for robust', () => {
    const pool = buildPoolForSubset([
      { wireModel: 'gpt-6.2-astra', efforts: ['low', 'medium', 'high'] },
      { wireModel: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high'] },
    ]);

    for (const mode of ['balanced', 'economy', 'auto']) {
      const ordered = orderFallbackChoices(pool, { objective: { goal: 'cost', mode } });
      expect(ordered.map(entry => ({
        wireModel: entry.wireModel, tier: entry.tier, effort: entry.choice.effort,
      }))).toEqual([
        { wireModel: 'gpt-6.2-sol', tier: 'standard', effort: 'medium' },
        { wireModel: 'gpt-6.2-astra', tier: 'premium', effort: 'medium' },
      ]);
    }

    const robust = orderFallbackChoices(pool, { objective: { goal: 'cost', mode: 'robust' } });
    expect(robust.map(entry => ({
      wireModel: entry.wireModel, tier: entry.tier, effort: entry.choice.effort,
    }))).toEqual([
      { wireModel: 'gpt-6.2-astra', tier: 'premium', effort: 'medium' },
      { wireModel: 'gpt-6.2-sol', tier: 'standard', effort: 'medium' },
    ]);
  });

  it('orders lightweight before standard for economy while keeping balanced, auto, and default standard-first', () => {
    const models = ['gpt-6.2-astra', 'gpt-6.2-sol', 'claude-haiku-5.5', 'unclass-model', 'none-model'];
    const codingTiers = {
      'gpt-6-2-astra': { tier: 'premium', releaseDate: '2026-11-17', vendor: 'openai' },
      'gpt-6-2-sol': { tier: 'standard', releaseDate: '2026-11-17', vendor: 'openai' },
      'claude-haiku-5-5': { tier: 'lightweight', releaseDate: '2026-10-15', vendor: 'anthropic' },
      'none-model': { tier: 'none', releaseDate: '2026-11-20', vendor: 'openai' },
    };

    expect(orderTierModels(models, { provider: 'copilot', codingTiers, objective: 'economy' })).toEqual([
      'claude-haiku-5.5', 'gpt-6.2-sol', 'unclass-model', 'gpt-6.2-astra', 'none-model',
    ]);
    for (const objective of ['default', 'balanced', 'auto']) {
      expect(orderTierModels(models, { provider: 'copilot', codingTiers, objective })).toEqual([
        'gpt-6.2-sol', 'gpt-6.2-astra', 'unclass-model', 'claude-haiku-5.5', 'none-model',
      ]);
    }
    expect(orderTierModels(models, { provider: 'copilot', codingTiers, objective: 'robust' })).toEqual([
      'gpt-6.2-astra', 'gpt-6.2-sol', 'unclass-model', 'claude-haiku-5.5', 'none-model',
    ]);
  });

  it('normalizes lookup IDs across casing, dots, underscores, and provider prefixes', () => {
    expect(toLookupId('gpt-5.3-codex', 'copilot')).toBe('gpt-5-3-codex');
    expect(toLookupId('GPT_5.3_Codex', 'copilot')).toBe('gpt-5-3-codex');
    expect(toLookupId('github-copilot/gpt-5.3-codex', 'copilot')).toBe('gpt-5-3-codex');
    expect(DEFAULT_CODING_TIERS['gpt-5-3-codex']).toEqual({
      tier: 'standard',
      releaseDate: '2026-02-05',
      vendor: 'openai',
    });
  });

  it('ranks a catalogued model by its recorded vendor for fallback and recovery even when its wire ID gives no hint', () => {
    const models = ['other-coder', 'gemini-4-neon', 'house-coder'];
    const codingTiers = {
      'house-coder': { tier: 'standard', releaseDate: '2026-10-01', vendor: 'openai' },
      'gemini-4-neon': { tier: 'standard', releaseDate: '2026-11-18', vendor: 'google' },
      'other-coder': { tier: 'standard', releaseDate: '2026-11-19', vendor: 'microsoft' },
    };
    const pool = buildPoolForSubset(models.map(wireModel => ({ wireModel, efforts: ['medium'] })));
    const ordered = orderFallbackChoices(pool, { codingTiers });
    expect(ordered.map(entry => ({ wireModel: entry.wireModel, vendorBucket: entry.vendorBucket }))).toEqual([
      { wireModel: 'house-coder', vendorBucket: 0 },
      { wireModel: 'gemini-4-neon', vendorBucket: 1 },
      { wireModel: 'other-coder', vendorBucket: 2 },
    ]);
    expect(orderTierModels(models, { provider: 'copilot', codingTiers }))
      .toEqual(['house-coder', 'gemini-4-neon', 'other-coder']);
  });

  it('sorts uncatalogued vendor-looking IDs with other vendors in unclassified by date then wire ID', () => {
    const codingTiers = {
      'alpha-other': { releaseDate: '2026-11-20' },
    };
    const models = ['gpt-9-preview', 'gemini-next', 'claude-next', 'alpha-other'];
    const pool = buildPoolForSubset(models.map(wireModel => ({ wireModel, efforts: ['medium'] })));
    const ordered = orderFallbackChoices(pool, { codingTiers });
    expect(ordered.map(entry => ({
      wireModel: entry.wireModel,
      tier: entry.tier,
      vendorBucket: entry.vendorBucket,
    }))).toEqual([
      { wireModel: 'alpha-other', tier: 'unclassified', vendorBucket: 2 },
      { wireModel: 'claude-next', tier: 'unclassified', vendorBucket: 2 },
      { wireModel: 'gemini-next', tier: 'unclassified', vendorBucket: 2 },
      { wireModel: 'gpt-9-preview', tier: 'unclassified', vendorBucket: 2 },
    ]);
  });

  it('keeps a vendor-only entry unclassified while ranking it ahead of unrecorded models in that tier', () => {
    const codingTiers = {
      'alpha-unrecorded': { releaseDate: '2026-11-20' },
      'zeta-vendor-only': { vendor: 'openai' },
    };
    const pool = buildPoolForSubset([
      { wireModel: 'alpha-unrecorded', efforts: ['medium'] },
      { wireModel: 'zeta-vendor-only', efforts: ['medium'] },
    ]);
    const ordered = orderFallbackChoices(pool, { codingTiers });
    expect(ordered.map(entry => ({
      wireModel: entry.wireModel,
      tier: entry.tier,
      vendorBucket: entry.vendorBucket,
      releaseDate: entry.releaseDate,
    }))).toEqual([
      { wireModel: 'zeta-vendor-only', tier: 'unclassified', vendorBucket: 0, releaseDate: null },
      { wireModel: 'alpha-unrecorded', tier: 'unclassified', vendorBucket: 2, releaseDate: '2026-11-20' },
    ]);
  });

  it('uses recorded vendors on native providers instead of inferring from the serving provider', () => {
    expect(orderTierModels(['gpt-6-sol', 'gpt-6.2-sol', 'gpt-6.1-sol'], { provider: 'openai' }))
      .toEqual(['gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-sol']);
    const codingTiers = {
      'gpt-older': { tier: 'standard', releaseDate: '2026-10-01', vendor: 'openai' },
      'deployment-newer': { tier: 'standard', releaseDate: '2026-11-18' },
    };
    expect(orderTierModels(['deployment-newer', 'gpt-older'], { provider: 'openai', codingTiers }))
      .toEqual(['gpt-older', 'deployment-newer']);
  });

  it('orders bundled Copilot models by their backfilled recorded vendors for fallback and recovery', () => {
    const models = ['gemini-4-neon', 'gpt-6.2-sol', 'claude-sonnet-5.5', 'mai-code-2'];
    const expected = ['gpt-6.2-sol', 'claude-sonnet-5.5', 'gemini-4-neon', 'mai-code-2'];
    const pool = buildPoolForSubset(models.map(wireModel => ({ wireModel, efforts: ['medium'] })));
    expect(orderFallbackChoices(pool).map(entry => entry.wireModel)).toEqual(expected);
    expect(orderTierModels(models, { provider: 'copilot' })).toEqual(expected);
  });

  it('shares one bucket between OpenAI and Anthropic, ordered by newest release first', () => {
    const codingTiers = {
      'claude-newer': { tier: 'standard', releaseDate: '2026-11-18', vendor: 'anthropic' },
      'claude-older': { tier: 'standard', releaseDate: '2026-10-20', vendor: 'anthropic' },
      'gpt-6-2-sol': { tier: 'standard', releaseDate: '2026-11-17', vendor: 'openai' },
    };
    expect(orderTierModels(['claude-older', 'gpt-6.2-sol', 'claude-newer'], { provider: 'copilot', codingTiers }))
      .toEqual(['claude-newer', 'gpt-6.2-sol', 'claude-older']);
  });

  test.each([
    ['balanced', ['gpt-6.2-astra', 'claude-haiku-5.5', 'mai-code-2', 'gemini-4-neon'],
      ['gemini-4-neon', 'mai-code-2', 'gpt-6.2-astra', 'claude-haiku-5.5']],
    ['balanced', ['gpt-6.2-astra', 'claude-haiku-5.5', 'mai-code-2'],
      ['mai-code-2', 'gpt-6.2-astra', 'claude-haiku-5.5']],
    ['robust', ['gpt-6.2-sol', 'gemini-4-argon'], ['gemini-4-argon', 'gpt-6.2-sol']],
  ])('applies %s tier priority before vendor bucket for %p', (objective, models, expected) => {
    const codingTiers = {
      'claude-haiku-5-5': { tier: 'lightweight', vendor: 'anthropic' },
      'gemini-4-argon': { tier: 'premium', vendor: 'google' },
      'gemini-4-neon': { tier: 'standard', releaseDate: '2026-11-18', vendor: 'google' },
      'gpt-6-2-astra': { tier: 'premium', vendor: 'openai' },
      'gpt-6-2-sol': { tier: 'standard', vendor: 'openai' },
      'mai-code-2': { tier: 'standard', releaseDate: '2026-11-19', vendor: 'microsoft' },
    };
    expect(orderTierModels(models, { provider: 'copilot', codingTiers, objective })).toEqual(expected);
  });

  it('ranks unclassified models by vendor before date and wire ID', () => {
    const models = ['alpha-other', 'gemini-new', 'gpt-undated', 'claude-dated'];
    const codingTiers = {
      'alpha-other': { releaseDate: '2026-11-20', vendor: 'microsoft' },
      'claude-dated': { releaseDate: '2026-10-20', vendor: 'anthropic' },
      'gemini-new': { releaseDate: '2026-11-18', vendor: 'google' },
      'gpt-undated': { vendor: 'openai' },
    };
    expect(orderTierModels(models, { provider: 'copilot', codingTiers }))
      .toEqual(['claude-dated', 'gpt-undated', 'gemini-new', 'alpha-other']);
  });

  it('places standard Codex ahead of a newer lightweight nano', () => {
    const pool = buildPoolForSubset([
      { wireModel: 'gpt-6.1-nano', efforts: ['low', 'medium', 'high'] },
      { wireModel: 'gpt-5.3-codex', efforts: ['low', 'medium', 'high'] },
    ]);
    const tiers = {
      ...DEFAULT_CODING_TIERS,
      'gpt-6-1-nano': { tier: 'lightweight', releaseDate: '2026-11-20' },
    };
    const ordered = orderFallbackChoices(pool, { codingTiers: tiers, objective: 'balanced' });
    expect(ordered.map(entry => entry.wireModel)).toEqual(['gpt-5.3-codex', 'gpt-6.1-nano']);
  });
});
