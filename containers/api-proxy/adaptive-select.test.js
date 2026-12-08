'use strict';

const vectors = require('./fixtures/adaptive/fw2-selector.json');
const { ADAPTIVE_REASONS, selectAdaptive, validSummary } = require('./adaptive-select');

// The vectors give each fake model's credits per token; AWF prices real models from its tariffs.
function priceFrom(tariffs) {
  return (pair, tokens) => {
    const tariff = tariffs[pair.slice(pair.indexOf('/') + 1, pair.lastIndexOf('@'))];
    if (!tariff) return null;
    let output = tokens.output * tariff.output;
    if (tariff.reasoning !== null && tokens.reasoning !== null) {
      output = (tokens.output - tokens.reasoning) * tariff.output + tokens.reasoning * tariff.reasoning;
    }
    return tokens.input * tariff.input + tokens.cache_read * tariff.cache_read +
      tokens.cache_write * tariff.cache_write + output;
  };
}

// Numbers agree to a relative tolerance of 1e-9 (vectors.arithmetic); everything else exactly.
function expectSame(actual, expected, path = 'receipt') {
  if (typeof expected === 'number' && typeof actual === 'number') {
    const scale = Math.max(Math.abs(expected), Math.abs(actual));
    if (Math.abs(actual - expected) > Math.max(1e-12, 1e-9 * scale)) {
      throw new Error(`${path}: expected ${expected}, received ${actual}`);
    }
    return;
  }
  if (expected === null || typeof expected !== 'object') {
    if (actual !== expected) throw new Error(`${path}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
    return;
  }
  expect(Array.isArray(actual)).toBe(Array.isArray(expected));
  expect(Object.keys(actual ?? {}).sort()).toEqual(Object.keys(expected).sort());
  for (const key of Object.keys(expected)) expectSame(actual[key], expected[key], `${path}.${key}`);
}

describe('adaptive selection oracle vectors', () => {
  const timelineSteps = vectors.timelines.flatMap(timeline =>
    timeline.steps.map((step, index) => [`${timeline.name} run ${index}`, step, timeline.tariffs]));

  it.each(timelineSteps)('%s', (_name, step, tariffs) => {
    const receipt = selectAdaptive({ summary: step.summary, rank: step.rank, job: step.job, price: priceFrom(tariffs) });
    expectSame(receipt, step.receipt);
  });

  it.each(vectors.cases.map(vector => [vector.name, vector]))('%s', (_name, vector) => {
    const receipt = selectAdaptive({
      summary: vector.summary, rank: vector.rank, job: vector.job, price: priceFrom(vectors.tariffs),
    });
    expectSame(receipt, vector.receipt);
  });

  it('uses only the documented reasons, and the vectors use each one', () => {
    const used = new Set([
      ...vectors.cases.map(vector => vector.receipt.reason),
      ...vectors.timelines.flatMap(timeline => timeline.steps.map(step => step.receipt.reason)),
    ]);
    expect([...used].sort()).toEqual([...ADAPTIVE_REASONS].sort());
    expect(Object.keys(vectors.reasons).sort()).toEqual([...ADAPTIVE_REASONS].sort());
  });

  it('advances a live challenger test budget across consecutive timeline steps', () => {
    for (const timeline of vectors.timelines) {
      if (timeline.mode !== 'live') continue;
      for (let i = 0; i + 1 < timeline.steps.length; i += 1) {
        const current = timeline.steps[i];
        const next = timeline.steps[i + 1];
        if (current.receipt.role !== 'test' || next.summary.generation !== current.summary.generation) continue;
        const pair = current.receipt.selected;
        const before = current.summary.pairs.find(entry => entry.pair === pair)?.tests ?? 0;
        const after = next.summary.pairs.find(entry => entry.pair === pair)?.tests ?? 0;
        expect(after).toBe(before + 1);
      }
    }
  });
});

describe('selectAdaptive input handling', () => {
  const job = { workflow: 'pr-sous-chef', run_id: '45000000812', attempt: 1 };
  const rank = ['github-copilot/model-a@high', 'github-copilot/model-b@high'];
  const price = () => null;

  it.each([
    ['a string', 'invalid'],
    ['a pair without counts', { ...vectors.cases.find(c => c.name === 'cheaper-test').summary, pairs: [{ pair: rank[1] }] }],
    ['a malformed pair name', { ...vectors.cases.find(c => c.name === 'cheaper-test').summary, incumbent: 'model-b' }],
    ['duplicate pairs', (() => {
      const summary = vectors.cases.find(c => c.name === 'cheaper-test').summary;
      return { ...summary, pairs: [summary.pairs[0], summary.pairs[0]] };
    })()],
  ])('routes ordinarily when the summary is %s', (_name, summary) => {
    expect(selectAdaptive({ summary, rank, job, price })).toMatchObject({
      role: 'ordinary', selected: rank[0], reason: 'invalid_evidence', concurrency: null,
    });
  });

  it('honours an ordinary pick that is not first in the eligible rank', () => {
    const receipt = selectAdaptive({ summary: null, rank, ordinary: rank[1], job, price });
    expect(receipt).toMatchObject({ role: 'ordinary', selected: rank[1], ordinary: rank[1], reason: 'summary_missing' });
  });

  it('accepts a caller-resolved concrete level only when summary.level is "auto"', () => {
    const base = vectors.cases.find(c => c.name === 'cheaper-test');
    const autoSummary = { ...base.summary, level: 'auto' };
    const tariffs = priceFrom(vectors.tariffs);

    expect(selectAdaptive({ summary: autoSummary, rank: base.rank, job: base.job, price: tariffs }))
      .toMatchObject({ role: 'ordinary', reason: 'invalid_evidence' });
    expect(selectAdaptive({ summary: autoSummary, rank: base.rank, job: base.job, price: tariffs, level: 'balanced' }))
      .toEqual(base.receipt);
    expect(selectAdaptive({ summary: autoSummary, rank: base.rank, job: base.job, price: tariffs, level: 'auto' }))
      .toMatchObject({ role: 'ordinary', reason: 'invalid_evidence' });
    expect(selectAdaptive({ summary: base.summary, rank: base.rank, job: base.job, price: tariffs, level: 'economy' }))
      .toMatchObject({ role: 'ordinary', reason: 'invalid_evidence' });
  });
});

describe('cost estimate guards', () => {
  const job = { workflow: 'pr-sous-chef', run_id: '45000000812', attempt: 1 };
  const baseSummary = vectors.cases.find(c => c.name === 'cheaper-test').summary;
  const tokens = baseSummary.pairs[0].tokens;

  const makeSummary = pairs => ({
    ...baseSummary,
    incumbent: 'github-copilot/model-b@high',
    pairs,
  });

  const makePair = (pair, overrides = {}) => ({
    pair,
    wins: 1.98,
    losses: 0,
    runs: 2,
    credits: 10,
    model_credits: 10,
    bills: 2,
    tokens,
    streak: 0,
    tests: 0,
    suspended: null,
    ...overrides,
  });

  it('refuses to estimate a cheaper rival when incumbent model_credits exceeds credits', () => {
    const summary = makeSummary([
      makePair('github-copilot/model-b@high', { credits: 10, model_credits: 28 }),
    ]);
    const rank = ['github-copilot/model-a@high', 'github-copilot/model-b@high'];
    const ratioPrice = pair => (pair === rank[0] ? 1 : 10);

    expect(validSummary(summary, job)).toBe(true);
    const receipt = selectAdaptive({ summary, rank, job, price: ratioPrice });
    expect(receipt).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-b@high',
      ordinary: 'github-copilot/model-a@high',
      incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
      reason: 'no_challenger',
    });
    expect(receipt.costs).toEqual({
      'github-copilot/model-b@high': { credits: 10, basis: 'measured' },
    });
  });

  it('keeps valid measured rival costs while refusing estimates from an inconsistent incumbent', () => {
    const summary = makeSummary([
      makePair('github-copilot/model-b@high', { credits: 10, model_credits: 28 }),
      makePair('github-copilot/model-a@high', { wins: 1, runs: 1, credits: 4, model_credits: 4, bills: 1, tests: 1 }),
    ]);
    const rank = [
      'github-copilot/model-c@high',
      'github-copilot/model-a@high',
      'github-copilot/model-b@high',
    ];
    const ratioPrice = pair => (pair === 'github-copilot/model-c@high' ? 1 : 10);

    const receipt = selectAdaptive({ summary, rank, job, price: ratioPrice });
    expect(receipt).toMatchObject({
      role: 'test',
      selected: 'github-copilot/model-a@high',
      reason: 'challenger_hopeful_clears_need',
    });
    expect(receipt.costs).toEqual({
      'github-copilot/model-b@high': { credits: 10, basis: 'measured' },
      'github-copilot/model-a@high': { credits: 4, basis: 'measured' },
    });
  });

  it.each([
    ['an overflowing tariff ratio', { credits: 10, model_credits: 10 }, Number.MAX_VALUE, 1e-10],
    ['a negative rival tariff price', { credits: 10, model_credits: 10 }, -1, 10],
    ['a negative incumbent tariff price', { credits: 10, model_credits: 10 }, 1, -10],
    ['a NaN rival tariff price', { credits: 10, model_credits: 10 }, Number.NaN, 10],
    ['a negative rival tariff price with an unmeasured incumbent', { credits: null, model_credits: null, bills: 0 }, -5, 10],
  ])('refuses %s instead of recording a negative or non-finite estimate', (_label, incOverrides, rivalPrice, incPrice) => {
    const summary = makeSummary([
      makePair('github-copilot/model-b@high', incOverrides),
    ]);
    const rank = ['github-copilot/model-a@high', 'github-copilot/model-b@high'];
    const customPrice = pair => (pair === rank[0] ? rivalPrice : incPrice);

    expect(validSummary(summary, job)).toBe(true);
    const receipt = selectAdaptive({ summary, rank, job, price: customPrice });
    expect(receipt.role).toBe('serve');
    expect(receipt.selected).toBe('github-copilot/model-b@high');
    expect(receipt.costs).not.toHaveProperty('github-copilot/model-a@high');
    for (const entry of Object.values(receipt.costs)) {
      expect(Number.isFinite(entry.credits)).toBe(true);
      expect(entry.credits).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('sibling-effort selection', () => {
  const price = priceFrom(vectors.tariffs);

  it('switches to a better sibling without testing another effort of the same base', () => {
    const switchCase = vectors.cases.find(c => c.name === 'switch');
    const [incumbent, rival] = switchCase.summary.pairs;
    const sibling = { ...rival, pair: 'github-copilot/model-b@low', losses: 1, runs: rival.runs + 1 };
    const summary = { ...switchCase.summary, level: 'economy', pairs: [incumbent, sibling] };
    const rank = ['github-copilot/model-b@medium', incumbent.pair, sibling.pair];

    const receipt = selectAdaptive({ summary, rank, job: switchCase.job, price });
    expect(receipt).toMatchObject({
      role: 'serve',
      selected: sibling.pair,
      incumbent: { before: incumbent.pair, after: sibling.pair },
      reason: 'incumbent_switched',
    });
  });
});

describe('simplified selector and last_ok incumbent guard', () => {
  const cheaperCase = vectors.cases.find(c => c.name === 'cheaper-test');
  const switchCase = vectors.cases.find(c => c.name === 'switch');
  const job = cheaperCase.job;
  const price = priceFrom(vectors.tariffs);
  const tokens = cheaperCase.summary.pairs[0].tokens;
  const stripLegacy = pairs => pairs.map(({ streak: _s, suspended: _u, ...rest }) => rest);

  const minimalExplore = (overrides = {}) => ({
    allowed: true,
    reason: 'clear',
    mode: 'queued',
    turn: true,
    in_flight: 0,
    ...overrides,
  });

  const minimalPair = (pair, overrides = {}) => ({
    pair,
    wins: 0,
    losses: 0,
    runs: 0,
    credits: null,
    model_credits: null,
    bills: 0,
    tokens: null,
    tests: 0,
    ...overrides,
  });

  const minimalSummary = (overrides = {}) => ({
    v: 2,
    workflow: job.workflow,
    run: { id: job.run_id, number: 812, attempt: 1 },
    generation: '9f2c41d0',
    mode: 'live',
    scope: 'copilot/cost/shared',
    level: 'balanced',
    explore: minimalExplore(),
    incumbent: 'github-copilot/model-b@high',
    pairs: [],
    ...overrides,
  });

  it('enforces the 20-test allowance cleanly when in_flight is 0', () => {
    const base = vectors.cases.find(c => c.name === 'allowance-19-tests');
    const summary19 = {
      ...base.summary,
      explore: { ...base.summary.explore, turn: true, in_flight: 0 },
    };
    expect(selectAdaptive({ summary: summary19, rank: base.rank, job: base.job, price })).toMatchObject({
      role: 'test',
      selected: 'github-copilot/model-f@high',
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'challenger_hopeful_clears_need',
    });

    const summary20 = {
      ...summary19,
      pairs: summary19.pairs.map(entry => (entry.pair === 'github-copilot/model-f@high' ? { ...entry, tests: 20 } : entry)),
    };
    expect(selectAdaptive({ summary: summary20, rank: base.rank, job: base.job, price })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-b@high',
      concurrency: { turn: true, in_flight: 0, capacity: null },
      reason: 'no_challenger',
    });
  });

  it('accepts and ignores legacy held, share, streak, and suspended fields without blocking or probing', () => {
    const inc = stripLegacy(cheaperCase.summary.pairs)[0];
    const summary = {
      ...minimalSummary({
        explore: { ...minimalExplore(), share: false },
        pairs: [
          { ...inc, streak: 5, suspended: { pending: 5, probe_due: false } },
          {
            ...minimalPair('github-copilot/model-a@high', { wins: 0, losses: 0, runs: 0, tests: 0 }),
            streak: 3,
            suspended: { pending: 3, probe_due: true },
          },
          {
            ...minimalPair('github-copilot/model-c@high', { wins: 0, losses: 3, runs: 3, tests: 3 }),
            streak: 3,
            suspended: { pending: 3, probe_due: false },
          },
          {
            ...minimalPair('github-copilot/model-d@high', { wins: 0, losses: 3, runs: 3, tests: 3 }),
            streak: 3,
            suspended: { pending: 3, probe_due: false },
          },
        ],
      }),
      held: true,
    };

    expect(validSummary(summary, job)).toBe(true);
    expect(selectAdaptive({
      summary,
      rank: ['github-copilot/model-a@high', 'github-copilot/model-b@high', 'github-copilot/model-c@high'],
      job,
      price,
    })).toMatchObject({
      role: 'test',
      selected: 'github-copilot/model-a@high',
      incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'challenger_hopeful_clears_need',
    });
  });

  it.each([
    ['omitted', {}],
    ['true', { last_ok: true }],
    ['null', { last_ok: null }],
  ])('allows takeover when rival last_ok is %s', (_label, lastOkOverride) => {
    const [inc, rival] = stripLegacy(switchCase.summary.pairs);
    const summary = minimalSummary({
      level: switchCase.summary.level,
      incumbent: inc.pair,
      pairs: [inc, { ...rival, ...lastOkOverride }],
    });

    expect(validSummary(summary, switchCase.job)).toBe(true);
    expect(selectAdaptive({ summary, rank: switchCase.rank, job: switchCase.job, price })).toMatchObject({
      role: 'serve',
      selected: rival.pair,
      incumbent: { before: inc.pair, after: rival.pair },
      reason: 'incumbent_switched',
    });
  });

  it('does not let a cheaper last_ok: false rival shadow another qualifying takeover candidate', () => {
    const [inc, rival] = stripLegacy(switchCase.summary.pairs);
    const cheaperBlocked = { ...rival, credits: 8, model_credits: 8, tests: 20, last_ok: false };
    const secondRival = { ...rival, pair: 'github-copilot/model-h@high', last_ok: true };
    const skipToQualifying = minimalSummary({
      level: switchCase.summary.level,
      incumbent: inc.pair,
      pairs: [
        { ...inc, last_ok: true },
        cheaperBlocked,
        secondRival,
      ],
    });
    expect(selectAdaptive({
      summary: skipToQualifying,
      rank: [rival.pair, secondRival.pair, inc.pair],
      job: switchCase.job,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: secondRival.pair,
      incumbent: { before: inc.pair, after: secondRival.pair },
      reason: 'incumbent_switched',
    });
  });

  it('keeps an existing usable incumbent sticky even when its own last_ok is false', () => {
    const inc = { ...stripLegacy(cheaperCase.summary.pairs)[0], last_ok: false };
    const summary = minimalSummary({
      incumbent: inc.pair,
      pairs: [
        inc,
        minimalPair('github-copilot/model-c@high', {
          wins: 10, losses: 0, runs: 10, credits: 60, model_credits: 60, bills: 10, tokens, tests: 1, last_ok: true,
        }),
      ],
    });

    expect(selectAdaptive({
      summary,
      rank: ['github-copilot/model-b@high', 'github-copilot/model-c@high'],
      job,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: inc.pair,
      incumbent: { before: inc.pair, after: inc.pair },
      reason: 'no_challenger',
    });
  });

  it('skips last_ok: false candidates when installing a replacement incumbent', () => {
    const summary = minimalSummary({
      incumbent: 'github-copilot/model-e@high', // off-rank
      pairs: [
        minimalPair('github-copilot/model-a@high', {
          wins: 5, losses: 1, runs: 6, credits: 12, model_credits: 12, bills: 6, tokens, tests: 20, last_ok: false,
        }),
        minimalPair('github-copilot/model-c@high', {
          wins: 5, losses: 0, runs: 5, credits: 40, model_credits: 40, bills: 5, tokens, tests: 1, last_ok: true,
        }),
      ],
    });

    expect(selectAdaptive({
      summary,
      rank: ['github-copilot/model-a@high', 'github-copilot/model-c@high'],
      job,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-c@high',
      incumbent: { before: 'github-copilot/model-e@high', after: 'github-copilot/model-c@high' },
      reason: 'incumbent_chosen',
    });
  });

  it('uses rank[0] as a priced provisional baseline without installing an incumbent when all ranked pairs have last_ok: false', () => {
    const rank = ['github-copilot/model-b@high', 'github-copilot/model-a@high'];
    const pairs = [
      minimalPair('github-copilot/model-b@high', {
        wins: 0, losses: 3, runs: 3, credits: 28, model_credits: 28, bills: 3, tokens, tests: 1, last_ok: false,
      }),
      minimalPair('github-copilot/model-a@high', {
        wins: 0, losses: 1, runs: 1, credits: 12, model_credits: 12, bills: 1, tokens, tests: 1, last_ok: false,
      }),
    ];

    // Off-rank incumbent stays unchanged (not installed/reset), challenger tests on open turn
    expect(selectAdaptive({
      summary: minimalSummary({ incumbent: 'github-copilot/model-e@high', pairs }),
      rank,
      job,
      price,
    })).toMatchObject({
      role: 'test',
      selected: 'github-copilot/model-a@high',
      incumbent: { before: 'github-copilot/model-e@high', after: 'github-copilot/model-e@high' },
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'challenger_hopeful_clears_need',
    });

    // Without turn, serves provisional baseline with no_turn and keeps incumbent unchanged
    expect(selectAdaptive({
      summary: minimalSummary({ incumbent: null, explore: minimalExplore({ turn: false }), pairs }),
      rank,
      job,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-b@high',
      incumbent: { before: null, after: null },
      concurrency: { turn: false, in_flight: 0, capacity: 1 },
      reason: 'no_turn',
    });

    // When rival is at 20-test cap, serves provisional baseline with no_challenger (not incumbent_chosen)
    expect(selectAdaptive({
      summary: minimalSummary({
        incumbent: null,
        pairs: [pairs[0], { ...pairs[1], tests: 20 }],
      }),
      rank,
      job,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-b@high',
      incumbent: { before: null, after: null },
      concurrency: { turn: true, in_flight: 0, capacity: null },
      reason: 'no_challenger',
    });
  });

  it('tests the next eligible distinct shortlist pair without promotion when an unpriceable provisional baseline has last_ok: false', () => {
    const rank = [
      'github-copilot/model-a@high',
      'github-copilot/model-a@low',
      'github-copilot/model-b@high',
      'github-copilot/model-c@high',
    ];
    const makeAllFailed = (bTests, cTests = 0) => minimalSummary({
      incumbent: null,
      pairs: [
        minimalPair('github-copilot/model-a@high', { wins: 0, losses: 1, runs: 1, tests: 1, last_ok: false }),
        minimalPair('github-copilot/model-a@low', { wins: 0, losses: 1, runs: 1, tests: 0, last_ok: false }),
        minimalPair('github-copilot/model-b@high', { wins: 0, losses: 1, runs: 1, tests: bTests, last_ok: false }),
        minimalPair('github-copilot/model-c@high', { wins: 0, losses: 1, runs: 1, tests: cTests, last_ok: false }),
      ],
    });

    // Skips same-base sibling model-a@low and tests model-b@high without promoting it
    expect(selectAdaptive({ summary: makeAllFailed(1), rank, job, price })).toMatchObject({
      role: 'test',
      selected: 'github-copilot/model-b@high',
      incumbent: { before: null, after: null },
      costs: {},
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'challenger_hopeful_clears_need',
    });

    // When model-b@high has exhausted its 20-test budget, moves to next eligible shortlist pair model-c@high
    expect(selectAdaptive({ summary: makeAllFailed(20, 5), rank, job, price })).toMatchObject({
      role: 'test',
      selected: 'github-copilot/model-c@high',
      incumbent: { before: null, after: null },
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'challenger_hopeful_clears_need',
    });

    // Respects turn / concurrency cap on unpriceable provisional baseline
    expect(selectAdaptive({
      summary: { ...makeAllFailed(1), explore: minimalExplore({ in_flight: 1 }) },
      rank,
      job,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-a@high',
      incumbent: { before: null, after: null },
      concurrency: { turn: true, in_flight: 1, capacity: 1 },
      reason: 'no_turn',
    });

    // When all shortlist rivals have exhausted their 20-test budget, serves provisional baseline with no_challenger
    expect(selectAdaptive({ summary: makeAllFailed(20, 20), rank, job, price })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-a@high',
      incumbent: { before: null, after: null },
      concurrency: { turn: true, in_flight: 0, capacity: null },
      reason: 'no_challenger',
    });
  });

  it('serves the untried ordinary pick provisionally when an off-rank incumbent leaves no winners', () => {
    const rank = [
      'github-copilot/model-a@high',
      'github-copilot/model-b@high',
      'github-copilot/model-c@high',
    ];

    expect(selectAdaptive({
      summary: minimalSummary({ incumbent: 'github-copilot/model-e@high', pairs: [] }),
      rank,
      job,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-a@high',
      ordinary: 'github-copilot/model-a@high',
      incumbent: { before: 'github-copilot/model-e@high', after: 'github-copilot/model-e@high' },
      costs: {},
      concurrency: { turn: true, in_flight: 0, capacity: null },
      reason: 'no_challenger',
    });
  });

  it('keeps serving the failed provisional baseline when exploration is paused, off-turn, or a rerun', () => {
    const rank = [
      'github-copilot/model-a@high',
      'github-copilot/model-b@high',
      'github-copilot/model-c@high',
      'github-copilot/model-d@high',
    ];
    const failedFirst = minimalSummary({
      incumbent: null,
      pairs: [
        minimalPair('github-copilot/model-a@high', {
          wins: 0, losses: 1, runs: 1, credits: 12, model_credits: 12, bills: 1, tokens, tests: 0, last_ok: false,
        }),
      ],
    });

    expect(selectAdaptive({
      summary: { ...failedFirst, explore: minimalExplore({ allowed: false, reason: 'unexplained_runs' }) },
      rank,
      job,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-a@high',
      incumbent: { before: null, after: null },
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'explore_denied',
    });

    const rerunJob = { ...job, attempt: 2 };
    expect(selectAdaptive({
      summary: { ...failedFirst, run: { ...failedFirst.run, attempt: 2 } },
      rank,
      job: rerunJob,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-a@high',
      incumbent: { before: null, after: null },
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'attempt_not_first',
    });

    expect(selectAdaptive({
      summary: { ...failedFirst, explore: minimalExplore({ turn: false }) },
      rank,
      job,
      price,
    })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-a@high',
      incumbent: { before: null, after: null },
      concurrency: { turn: false, in_flight: 0, capacity: 1 },
      reason: 'no_turn',
    });
  });

  it('tests the next shortlist rival on a failed unpriceable provisional baseline when legacy summary omits last_ok', () => {
    const rank = [
      'github-copilot/model-a@high',
      'github-copilot/model-b@high',
      'github-copilot/model-c@high',
    ];
    expect(selectAdaptive({
      summary: minimalSummary({
        incumbent: null,
        pairs: [
          minimalPair('github-copilot/model-a@high', { wins: 0, losses: 1, runs: 1 }),
        ],
      }),
      rank,
      job,
      price,
    })).toMatchObject({
      role: 'test',
      selected: 'github-copilot/model-b@high',
      incumbent: { before: null, after: null },
      costs: {},
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'challenger_hopeful_clears_need',
    });
  });

  it('scores shortlist rivals when an unmeasured failed provisional baseline has a zero-cost tariff', () => {
    const rank = [
      'github-copilot/model-a@high',
      'github-copilot/model-b@high',
      'github-copilot/model-c@high',
    ];
    const zeroBaselinePrice = pair => ({
      'github-copilot/model-a@high': 0,
      'github-copilot/model-b@high': 1000,
      'github-copilot/model-c@high': 1,
    }[pair] ?? null);

    expect(selectAdaptive({
      summary: minimalSummary({
        incumbent: null,
        pairs: [
          minimalPair('github-copilot/model-a@high', {
            wins: 0, losses: 1, runs: 1, credits: null, model_credits: null, bills: 0, tokens, tests: 0, last_ok: false,
          }),
        ],
      }),
      rank,
      job,
      price: zeroBaselinePrice,
    })).toMatchObject({
      role: 'test',
      selected: 'github-copilot/model-c@high',
      incumbent: { before: null, after: null },
      costs: {
        'github-copilot/model-a@high': { credits: 0, basis: 'estimated' },
        'github-copilot/model-b@high': { credits: 1000, basis: 'estimated' },
        'github-copilot/model-c@high': { credits: 1, basis: 'estimated' },
      },
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'challenger_hopeful_clears_need',
    });
  });

  it('keeps an unmeasured zero-tariff incumbent when exploration is paused', () => {
    const incumbent = 'github-copilot/model-a@high';
    const rival = 'github-copilot/model-b@high';
    expect(selectAdaptive({
      summary: minimalSummary({
        incumbent,
        explore: minimalExplore({ allowed: false, reason: 'unexplained_runs' }),
        pairs: [
          minimalPair(incumbent, { wins: 1, losses: 5, runs: 6, tokens }),
          minimalPair(rival, { wins: 2, runs: 2, credits: 1, bills: 1 }),
        ],
      }),
      rank: [incumbent, rival],
      job,
      price: pair => pair === incumbent ? 0 : 1,
    })).toMatchObject({
      role: 'serve',
      selected: incumbent,
      incumbent: { before: incumbent, after: incumbent },
      reason: 'no_challenger',
    });
  });

  it('skips direct takeover on a provisional baseline and promotes once a candidate earns a counted win', () => {
    const rank = [
      'github-copilot/model-b@high',
      'github-copilot/model-c@high',
      'github-copilot/model-e@high',
      'github-copilot/model-a@high',
    ];
    const zeroWinRival = minimalPair('github-copilot/model-a@high', {
      wins: 0, losses: 1, runs: 1, credits: 12, model_credits: 12, bills: 1, tokens, tests: 20,
    });
    const strugglingBaseline = minimalPair('github-copilot/model-b@high', {
      wins: 0, losses: 5, runs: 5, credits: 28, model_credits: 28, bills: 5, tokens, tests: 0, last_ok: false,
    });

    // Provisional baseline: no direct takeover and off-shortlist tried pair is not priced/compared
    const provisionalReceipt = selectAdaptive({
      summary: minimalSummary({
        incumbent: null,
        explore: minimalExplore({ turn: false }),
        pairs: [strugglingBaseline, zeroWinRival],
      }),
      rank,
      job,
      price,
    });
    expect(provisionalReceipt).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-b@high',
      incumbent: { before: null, after: null },
      reason: 'no_turn',
    });
    expect(provisionalReceipt.costs).not.toHaveProperty('github-copilot/model-a@high');

    // Once that rival earns a counted win with last_ok !== false while no incumbent exists, it promotes normally
    const promotedReceipt = selectAdaptive({
      summary: minimalSummary({
        incumbent: null,
        pairs: [
          strugglingBaseline,
          minimalPair('github-copilot/model-a@high', {
            wins: 1, losses: 0, runs: 1, credits: 12, model_credits: 12, bills: 1, tokens, tests: 1, last_ok: true,
          }),
        ],
      }),
      rank: ['github-copilot/model-b@high', 'github-copilot/model-a@high'],
      job,
      price,
    });
    expect(promotedReceipt).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-a@high',
      incumbent: { before: null, after: 'github-copilot/model-a@high' },
      reason: 'incumbent_chosen',
    });
  });

  it.each([
    ['string last_ok', 'false'],
    ['numeric last_ok', 0],
    ['object last_ok', {}],
    ['array last_ok', [false]],
    ['undefined own last_ok', undefined],
  ])('rejects %s as invalid_evidence', (_label, badLastOk) => {
    const summary = minimalSummary({
      pairs: [{ ...stripLegacy(cheaperCase.summary.pairs)[0], last_ok: badLastOk }],
    });
    expect(validSummary(summary, job)).toBe(false);
    expect(selectAdaptive({ summary, rank: cheaperCase.rank, job, price })).toMatchObject({
      role: 'ordinary',
      reason: 'invalid_evidence',
      concurrency: null,
    });
  });
});
