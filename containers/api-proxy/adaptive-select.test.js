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
  const probeDueVector = vectors.cases.find(c => c.name === 'probe-due');
  const job = probeDueVector.job;
  const price = priceFrom(vectors.tariffs);
  const incumbentPair = 'github-copilot/model-b@high';
  const suspendedEntry = (pair, probeDue = true) => ({
    ...probeDueVector.summary.pairs.find(entry => entry.suspended !== null),
    pair,
    suspended: { pending: 3, probe_due: probeDue },
  });
  const incumbentEntry = () => ({
    ...probeDueVector.summary.pairs.find(entry => entry.pair === incumbentPair),
  });
  const makeSummary = (pairs, overrides = {}) => ({
    ...probeDueVector.summary,
    incumbent: incumbentPair,
    pairs,
    ...overrides,
  });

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

  it('probes the highest-ranked eligible sibling effort when the suspended effort left the rank', () => {
    const summary = makeSummary([incumbentEntry(), suspendedEntry('github-copilot/model-a@low')]);
    const rank = [
      'github-copilot/model-a@medium',
      'github-copilot/model-a@high',
      incumbentPair,
    ];

    const receipt = selectAdaptive({ summary, rank, job, price });
    expect(receipt).toMatchObject({
      role: 'probe',
      selected: 'github-copilot/model-a@medium',
      ordinary: 'github-copilot/model-a@medium',
      incumbent: { before: incumbentPair, after: incumbentPair },
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'probe_due',
    });
  });

  it('prefers the exact suspended effort over a higher-ranked sibling when both are in the rank', () => {
    const summary = makeSummary([incumbentEntry(), suspendedEntry('github-copilot/model-a@low')]);
    const rank = [
      'github-copilot/model-a@high',
      'github-copilot/model-a@low',
      incumbentPair,
    ];

    const receipt = selectAdaptive({ summary, rank, job, price });
    expect(receipt).toMatchObject({
      role: 'probe',
      selected: 'github-copilot/model-a@low',
      concurrency: { capacity: 1 },
      reason: 'probe_due',
    });
  });

  it('prefers another exact due pair of the same base over sibling fallback', () => {
    const summary = makeSummary([
      incumbentEntry(),
      suspendedEntry('github-copilot/model-a@low'),
      suspendedEntry('github-copilot/model-a@medium'),
    ]);
    const rank = [
      'github-copilot/model-a@high',
      'github-copilot/model-a@medium',
      incumbentPair,
    ];

    const receipt = selectAdaptive({ summary, rank, job, price });
    expect(receipt).toMatchObject({
      role: 'probe',
      selected: 'github-copilot/model-a@medium',
      concurrency: { capacity: 1 },
      reason: 'probe_due',
    });
  });

  it('orders sibling-fallback probes alongside other due probes by target rank position', () => {
    const summary = makeSummary([
      incumbentEntry(),
      suspendedEntry('github-copilot/model-a@low'),
      suspendedEntry('github-copilot/model-c@high'),
    ]);

    const siblingFirst = selectAdaptive({
      summary,
      rank: ['github-copilot/model-a@high', 'github-copilot/model-c@high', incumbentPair],
      job,
      price,
    });
    expect(siblingFirst).toMatchObject({
      role: 'probe',
      selected: 'github-copilot/model-a@high',
      reason: 'probe_due',
    });

    const exactFirst = selectAdaptive({
      summary,
      rank: ['github-copilot/model-c@high', 'github-copilot/model-a@high', incumbentPair],
      job,
      price,
    });
    expect(exactFirst).toMatchObject({
      role: 'probe',
      selected: 'github-copilot/model-c@high',
      reason: 'probe_due',
    });
  });

  it('schedules no probe when no effort of the suspended base is in the rank', () => {
    const summary = makeSummary([incumbentEntry(), suspendedEntry('github-copilot/model-a@low')]);
    const rank = [incumbentPair, 'github-copilot/model-c@high'];

    const receipt = selectAdaptive({ summary, rank, job, price });
    expect(receipt.role).not.toBe('probe');
    expect(receipt.reason).not.toBe('probe_due');
    expect(receipt.selected).toBe(incumbentPair);
  });

  it('blocks sibling efforts but counts them as one base toward the hold', () => {
    const summary = makeSummary([
      incumbentEntry(),
      suspendedEntry('github-copilot/model-a@low', false),
      suspendedEntry('github-copilot/model-a@medium', false),
      suspendedEntry('github-copilot/model-c@high', false),
    ]);
    const rank = ['github-copilot/model-a@high', 'github-copilot/model-c@high', incumbentPair];

    const receipt = selectAdaptive({ summary, rank, job, price });
    expect(receipt).toMatchObject({
      role: 'serve',
      selected: incumbentPair,
      reason: 'no_challenger',
    });
  });
});

describe('fixed concurrency cap and explicit workflow hold', () => {
  const cheaperCase = vectors.cases.find(c => c.name === 'cheaper-test');
  const probeCase = vectors.cases.find(c => c.name === 'probe-due');
  const job = cheaperCase.job;
  const price = priceFrom(vectors.tariffs);
  const stripLegacy = pairs => pairs.map(({ streak: _s, suspended: _u, ...rest }) => rest);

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

  it('keeps the legacy streak limit when old outcomes age out, without applying it in explicit mode', () => {
    const aged = vectors.cases.find(c => c.name === 'capacity-streak');
    const challenger = aged.rank[0];
    const summary = {
      ...aged.summary,
      pairs: aged.summary.pairs.map(entry => entry.pair === challenger ? { ...entry, streak: 3 } : entry),
    };
    const input = { rank: aged.rank, job: aged.job, price };

    expect(selectAdaptive({ ...input, summary })).toMatchObject({
      role: 'serve',
      selected: summary.incumbent,
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'no_turn',
    });
    expect(selectAdaptive({ ...input, summary: { ...summary, held: false } })).toMatchObject({
      role: 'test',
      selected: challenger,
      reason: 'challenger_hopeful_clears_need',
    });
  });

  it('serves the highest expected-rate eligible pair (breaking ties by rank) when held is true', () => {
    const tokens = cheaperCase.summary.pairs[0].tokens;
    const minimalPair = (pair, wins, losses, runs) => ({
      pair, wins, losses, runs, credits: 20, model_credits: 20, bills: runs, tokens, tests: 0,
    });
    const summary = {
      ...cheaperCase.summary,
      held: true,
      incumbent: 'github-copilot/model-c@high',
      pairs: [
        minimalPair('github-copilot/model-d@high', 30, 0, 30), // off-rank: must be ignored
        minimalPair('github-copilot/model-a@high', 1, 2, 3),
        minimalPair('github-copilot/model-b@high', 10, 0, 10),
        minimalPair('github-copilot/model-c@high', 10, 0, 10), // tied rate: rank order breaks tie
      ],
    };
    const rank = ['github-copilot/model-a@high', 'github-copilot/model-b@high', 'github-copilot/model-c@high'];

    expect(validSummary(summary, job)).toBe(true);
    expect(selectAdaptive({ summary, rank, job, price })).toMatchObject({
      role: 'serve',
      selected: 'github-copilot/model-b@high',
      ordinary: 'github-copilot/model-a@high',
      incumbent: { before: 'github-copilot/model-c@high', after: 'github-copilot/model-c@high' },
      costs: {},
      concurrency: { turn: true, in_flight: 0, capacity: null },
      reason: 'all_suspended',
    });
  });

  it('serves the ordinary pick when explicit hold has only a zero-run eligible record', () => {
    const ordinary = 'github-copilot/model-a@high';
    const rival = 'github-copilot/model-b@high';
    const summary = {
      ...cheaperCase.summary,
      held: true,
      pairs: [
        { pair: rival, wins: 0, losses: 0, runs: 0, credits: null, model_credits: null, bills: 0, tokens: null, tests: 0 },
      ],
    };

    expect(selectAdaptive({ summary, rank: [ordinary, rival], job, price })).toMatchObject({
      role: 'serve',
      selected: ordinary,
      reason: 'all_suspended',
    });
  });

  it('still considers a zero-run eligible record in a legacy hold', () => {
    const legacy = vectors.cases.find(c => c.name === 'hold-three-suspended');
    const [candidate, ...suspended] = legacy.summary.pairs;
    const summary = {
      ...legacy.summary,
      pairs: [
        { ...candidate, wins: 0, runs: 0, credits: null, model_credits: null, bills: 0, tokens: null },
        ...suspended,
      ],
    };

    expect(selectAdaptive({ summary, rank: legacy.rank, job: legacy.job, price })).toMatchObject({
      role: 'serve',
      selected: candidate.pair,
      reason: 'all_suspended',
    });
  });

  it('never blocks models, enters legacy hold, or schedules probes when held is false', () => {
    const incumbent = probeCase.summary.pairs.find(entry => entry.pair === 'github-copilot/model-b@high');
    const withLegacySuspensions = {
      ...probeCase.summary,
      held: false,
      incumbent: 'github-copilot/model-b@high',
      pairs: [
        { ...incumbent, streak: 5, suspended: { pending: 5, probe_due: false } },
        { ...incumbent, pair: 'github-copilot/model-a@high', wins: 0, losses: 0, runs: 0, credits: null, model_credits: null, bills: 0, tokens: null, streak: 3, tests: 0, suspended: { pending: 3, probe_due: true } },
        { ...incumbent, pair: 'github-copilot/model-c@high', wins: 0, losses: 3, runs: 3, credits: null, model_credits: null, bills: 0, tokens: null, streak: 3, tests: 3, suspended: { pending: 3, probe_due: false } },
        { ...incumbent, pair: 'github-copilot/model-d@high', wins: 0, losses: 3, runs: 3, credits: null, model_credits: null, bills: 0, tokens: null, streak: 3, tests: 3, suspended: { pending: 3, probe_due: false } },
      ],
    };
    const receipt = selectAdaptive({
      summary: withLegacySuspensions,
      rank: ['github-copilot/model-a@high', 'github-copilot/model-b@high', 'github-copilot/model-c@high'],
      job: probeCase.job,
      price,
    });
    expect(receipt).toMatchObject({
      role: 'test',
      selected: 'github-copilot/model-a@high',
      incumbent: { before: 'github-copilot/model-b@high', after: 'github-copilot/model-b@high' },
      concurrency: { turn: true, in_flight: 0, capacity: 1 },
      reason: 'challenger_hopeful_clears_need',
    });
  });

  it.each([
    ['null held', { ...cheaperCase.summary, held: null }],
    ['string held', { ...cheaperCase.summary, held: 'false' }],
    ['numeric held', { ...cheaperCase.summary, held: 0 }],
    ['undefined own held', { ...cheaperCase.summary, held: undefined }],
    ['malformed optional streak when held is present', {
      ...cheaperCase.summary,
      held: false,
      pairs: [{ ...stripLegacy(cheaperCase.summary.pairs)[0], streak: -1 }],
    }],
    ['malformed optional suspended when held is present', {
      ...cheaperCase.summary,
      held: false,
      pairs: [{ ...stripLegacy(cheaperCase.summary.pairs)[0], suspended: { pending: 1, probe_due: 'yes' } }],
    }],
    ['omitted streak when held is omitted', {
      ...cheaperCase.summary,
      pairs: cheaperCase.summary.pairs.map(({ streak: _s, ...rest }) => rest),
    }],
    ['omitted suspended when held is omitted', {
      ...cheaperCase.summary,
      pairs: cheaperCase.summary.pairs.map(({ suspended: _u, ...rest }) => rest),
    }],
  ])('rejects %s as invalid_evidence', (_label, summary) => {
    expect(validSummary(summary, job)).toBe(false);
    expect(selectAdaptive({ summary, rank: cheaperCase.rank, job, price })).toMatchObject({
      role: 'ordinary',
      reason: 'invalid_evidence',
      concurrency: null,
    });
  });
});
