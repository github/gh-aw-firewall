'use strict';

/**
 * Adaptive selection: one deterministic choice per run from a workflow's evidence summary.
 *
 * gh-aw's prepare step summarizes the workflow's routing history (the evidence summary,
 * `v: 2`) and AWF passes it here with the router's full eligible rank. The selector keeps a
 * usable incumbent, switches to a qualifying rival whose own record clears its need, and
 * tests a promising rival when it holds a turn with no earlier turn-holder in flight. Only
 * a model with at least one counted win and whose most recent counted outcome did not fail
 * (`last_ok !== false`) can take over or be installed as a replacement incumbent, though
 * other models remain eligible for challenger tests within their 20-test cap. Without a
 * usable incumbent or any promotable winner, the first ranked pair acts as a provisional
 * baseline without installing an incumbent or running direct takeover checks. It returns
 * the selection receipt AWF records before the primary starts. The function is pure: costs
 * it has not measured come from `price`.
 *
 * The oracle vectors in fixtures/adaptive/fw2-selector.json pin every decision and reason.
 */

const PRICE = Object.freeze({ economy: 100, balanced: 500, robust: 2500 });
const PRIOR_WINS = 4.5;
const PRIOR_LOSSES = 0.5;
const CAP = 0.999;
const TEST_RUNS = 20;
const SHORTLIST = 3;
const MAX_SUMMARY_PAIRS = 32;
const MAX_SUMMARY_BYTES = 16 * 1024;

const ADAPTIVE_REASONS = Object.freeze([
  'summary_missing', 'invalid_evidence',
  'incumbent_chosen', 'incumbent_switched', 'no_challenger',
  'explore_denied', 'attempt_not_first', 'no_turn',
  'challenger_hopeful_clears_need',
]);

const PAIR_PATTERN = /^[^\s/@]+\/[^\s@]+@[^\s@]+$/;

/** The base model of a pair: everything before `@`. */
function baseOf(pair) {
  return pair.slice(0, pair.lastIndexOf('@'));
}

/** Expected success rate, or the hopeful rate one standard deviation above it, capped at 0.999. */
function rate(wins, losses, hopeful) {
  const a = wins + PRIOR_WINS;
  const b = losses + PRIOR_LOSSES;
  const p = a / (a + b);
  return hopeful ? Math.min(CAP, p + Math.sqrt(p * (1 - p) / (a + b + 1))) : p;
}

/** Credits per successful run when each failure also costs `price`: (credits + price (1 - p)) / p. */
function score(credits, p, price) {
  return (credits + price * (1 - p)) / p;
}

const isCount = value => Number.isSafeInteger(value) && value >= 0;
const isAmount = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function validTokens(tokens) {
  if (tokens === null) return true;
  return isRecord(tokens) && ['input', 'cache_read', 'cache_write', 'output'].every(key => isAmount(tokens[key])) &&
    (tokens.reasoning === null || isAmount(tokens.reasoning));
}

function validPair(entry) {
  if (!isRecord(entry)) return false;
  const lastOkValid = !Object.hasOwn(entry, 'last_ok') ||
    entry.last_ok === null || typeof entry.last_ok === 'boolean';
  return typeof entry.pair === 'string' && PAIR_PATTERN.test(entry.pair) &&
    isAmount(entry.wins) && isAmount(entry.losses) && isCount(entry.runs) &&
    (entry.credits === null || isAmount(entry.credits)) &&
    (entry.model_credits === null || isAmount(entry.model_credits)) &&
    isCount(entry.bills) && validTokens(entry.tokens) && isCount(entry.tests) &&
    lastOkValid;
}

/**
 * Whether a summary is usable for this job: the known version and bounds, and the workflow, run
 * ID and attempt of the job AWF itself runs in.
 */
function validSummary(summary, job, resolvedLevel) {
  if (!isRecord(summary) || summary.v !== 2) return false;
  if (summary.workflow !== job.workflow || !isRecord(summary.run) ||
      summary.run.id !== job.run_id || summary.run.attempt !== job.attempt) return false;
  if (resolvedLevel !== undefined && (!Object.hasOwn(summary, 'level') || summary.level !== 'auto')) return false;
  const level = resolvedLevel === undefined ? summary.level : resolvedLevel;
  if (!['live', 'observe'].includes(summary.mode) ||
      typeof level !== 'string' || !Object.hasOwn(PRICE, level)) return false;
  if (typeof summary.generation !== 'string' || typeof summary.scope !== 'string') return false;
  if (summary.incumbent !== null && (typeof summary.incumbent !== 'string' || !PAIR_PATTERN.test(summary.incumbent))) {
    return false;
  }
  const explore = summary.explore;
  if (!isRecord(explore) || typeof explore.allowed !== 'boolean' ||
      typeof explore.turn !== 'boolean' || !isCount(explore.in_flight)) return false;
  if (!Array.isArray(summary.pairs) || summary.pairs.length > MAX_SUMMARY_PAIRS ||
      !summary.pairs.every(validPair)) {
    return false;
  }
  if (new Set(summary.pairs.map(entry => entry.pair)).size !== summary.pairs.length) return false;
  return Buffer.byteLength(JSON.stringify(summary), 'utf8') <= MAX_SUMMARY_BYTES;
}

function compareKeys(left, right) {
  for (let i = 0; i < left.length; i += 1) {
    if (left[i] < right[i]) return -1;
    if (left[i] > right[i]) return 1;
  }
  return 0;
}

function argmin(items, keyOf) {
  let best;
  let bestKey;
  for (const item of items) {
    const itemKey = keyOf(item);
    if (best === undefined || compareKeys(itemKey, bestKey) < 0) {
      best = item;
      bestKey = itemKey;
    }
  }
  return best;
}

function stringOrNull(value) {
  return typeof value === 'string' ? value : null;
}

/**
 * Decide one run's primary pair and its selection receipt.
 *
 * @param {object} input
 * @param {object|null|undefined} input.summary The evidence summary, or null when none was found.
 * @param {string[]} input.rank The router's full eligible rank of pairs, best first.
 * @param {string} [input.ordinary] The ordinary pick; defaults to the first ranked pair.
 * @param {{ workflow: string, run_id: string, attempt: number }} input.job AWF's own job.
 * @param {(pair: string, tokens: object) => number|null} input.price Credits for the given average
 *   tokens at the pair's own tariff, or null when the pair has no tariff of its own.
 * @param {string} [input.level] Concrete failure-price level resolved by the caller when
 *   `summary.level` is `"auto"`.
 * @returns {object} The selection receipt.
 */
function selectAdaptive({ summary, rank, ordinary = rank[0], job, price, level }) {
  const receipt = {
    event: 'adaptive_selection',
    v: 2,
    workflow: job.workflow,
    run: { id: job.run_id, attempt: job.attempt },
  };
  if (!validSummary(summary, job, level)) {
    return ordinaryReceipt(receipt, summary, ordinary);
  }

  const ctx = selectionContext(summary, rank, job, price, level);
  const decision = priceCandidates(ctx, chooseBaseline(ctx));
  const want = chooseChallenger(ctx, decision);
  const blockedReason = gateExplore(ctx, want);
  return finish(receipt, ctx, decision, ordinary, want, blockedReason);
}

function ordinaryReceipt(receipt, summary, ordinary) {
  const echo = isRecord(summary) ? summary : {};
  return Object.assign(receipt, {
    generation: stringOrNull(echo.generation),
    mode: stringOrNull(echo.mode),
    scope: stringOrNull(echo.scope),
    role: 'ordinary',
    explore_allowed: false,
    selected: ordinary,
    ordinary,
    would: null,
    incumbent: null,
    costs: {},
    concurrency: null,
    reason: summary === null || summary === undefined ? 'summary_missing' : 'invalid_evidence',
  });
}

function finish(receipt, ctx, decision, ordinary, want, blockedReason) {
  const { summary, allowed, costs } = ctx;
  const { mode, explore, incumbent: before } = summary;
  const { baseline, provisional, switched } = decision;
  const after = provisional ? before : baseline;
  const test = want !== null && blockedReason === null;
  const selected = test ? want : baseline;
  const observe = mode === 'observe';
  let reason = blockedReason;
  if (want === null) {
    reason = switched ? 'incumbent_switched' : after !== before ? 'incumbent_chosen' : 'no_challenger';
  } else if (test) {
    reason = 'challenger_hopeful_clears_need';
  }
  const costRecord = {};
  for (const [pair, [credits, basis]] of costs) costRecord[pair] = { credits, basis };
  return Object.assign(receipt, {
    generation: summary.generation,
    mode,
    scope: summary.scope,
    explore_allowed: allowed,
    role: observe ? 'observe' : test ? 'test' : 'serve',
    selected: observe ? ordinary : selected,
    ordinary,
    would: observe ? selected : null,
    incumbent: { before, after: observe ? before : after },
    costs: costRecord,
    concurrency: { turn: explore.turn, in_flight: explore.in_flight, capacity: want === null ? null : 1 },
    reason,
  });
}

function selectionContext(summary, rank, job, price, level) {
  const failurePrice = PRICE[level === undefined ? summary.level : level];
  const records = new Map(summary.pairs.map(entry => [entry.pair, entry]));
  const position = new Map(rank.map((pair, index) => [pair, index]));
  const allowed = summary.explore.allowed === true && job.attempt === 1;
  const canBeIncumbent = pair => {
    const entry = records.get(pair);
    return Boolean(entry && entry.wins > 0 && entry.last_ok !== false);
  };
  const keyOf = (pair, credits, hopeful) => {
    const entry = records.get(pair);
    const p = rate(entry?.wins ?? 0, entry?.losses ?? 0, hopeful);
    return [score(credits, p, failurePrice), position.get(pair) ?? position.size, pair];
  };

  const measured = pair => {
    const credits = records.get(pair)?.credits;
    return credits === null || credits === undefined ? null : [credits, 'measured'];
  };
  // A pair without a measured cost is priced from the baseline's own tokens at the pair's
  // tariff; only the baseline model's share of the cost is repriced.
  const costWith = (pair, baseline, provisional = false) => {
    const known = measured(pair);
    if (known) return known;
    const baselineRecord = baseline ? records.get(baseline) : undefined;
    if (!baselineRecord || baselineRecord.tokens === null) return null;
    const pairPrice = price(pair, baselineRecord.tokens);
    const baselinePrice = price(baseline, baselineRecord.tokens);
    if (!isAmount(pairPrice) || !isAmount(baselinePrice)) return null;
    const baselineCost = measured(baseline);
    if (baselinePrice === 0 && (!provisional || baselineCost)) return null;
    if (!baselineCost) return [pairPrice, 'estimated'];
    const modelCredits = baselineRecord.model_credits ?? baselineCost[0];
    if (modelCredits > baselineCost[0]) return null;
    const estimate = baselineCost[0] + modelCredits * (pairPrice / baselinePrice - 1);
    if (!Number.isFinite(estimate) || estimate < 0) return null;
    return [estimate, 'estimated'];
  };

  return { summary, rank, job, allowed, records, costs: new Map(), canBeIncumbent, keyOf, measured, costWith };
}

function chooseBaseline({ summary, rank, canBeIncumbent, measured, keyOf }) {
  const { incumbent } = summary;
  if (rank.includes(incumbent)) return { baseline: incumbent, provisional: false };

  const promotable = rank.filter(canBeIncumbent);
  if (promotable.length === 0) return { baseline: rank[0], provisional: true };
  const priced = promotable.filter(pair => measured(pair));
  const baseline = priced.length > 0
    ? argmin(priced, pair => keyOf(pair, measured(pair)[0], false))
    : promotable[0];
  return { baseline, provisional: false };
}

function priceCandidates(ctx, { baseline, provisional }) {
  const { rank, records, costs, canBeIncumbent, costWith, keyOf } = ctx;
  const baselineCost = costWith(baseline, baseline, provisional);
  const current = { baseline, baselineCost, provisional, switched: false };
  if (!baselineCost) return current;
  costs.set(baseline, baselineCost);
  if (provisional) return current;

  const tried = [];
  for (const pair of rank) {
    if (pair === baseline || !records.get(pair)?.runs || !canBeIncumbent(pair)) continue;
    const cost = costWith(pair, baseline);
    if (cost) {
      costs.set(pair, cost);
      tried.push(pair);
    }
  }
  if (tried.length === 0) return current;
  const expectedKey = pair => keyOf(pair, costs.get(pair)[0], false);
  const best = argmin(tried, expectedKey);
  if (expectedKey(best)[0] < keyOf(baseline, baselineCost[0], true)[0]) {
    // A pair that won on an estimate but cannot price itself keeps the estimate it won with.
    const bestCost = costWith(best, best) ?? costs.get(best);
    costs.set(best, bestCost);
    return { baseline: best, baselineCost: bestCost, provisional, switched: true };
  }
  return current;
}

function chooseChallenger(ctx, { baseline, baselineCost, provisional }) {
  const { rank, records, costs, costWith, keyOf } = ctx;
  const baselineRecord = baseline === undefined ? undefined : records.get(baseline);
  const failedUnpriceableProvisional = provisional && !baselineCost &&
    Boolean(baselineRecord && (baselineRecord.last_ok === false || baselineRecord.losses > 0));

  let want = null;
  if (baseline !== undefined && (baselineCost || failedUnpriceableProvisional)) {
    const baselineBase = baseOf(baseline);
    const seen = new Set();
    const shortlist = [];
    for (const pair of rank) {
      if (shortlist.length === SHORTLIST) break;
      const base = baseOf(pair);
      if (seen.has(base)) continue;
      seen.add(base);
      shortlist.push(base === baselineBase ? baseline : pair);
    }
    if (baselineCost) {
      const rivals = new Map();
      for (const pair of shortlist) {
        if (pair === baseline || (records.get(pair)?.tests ?? 0) >= TEST_RUNS) continue;
        const cost = costWith(pair, baseline, provisional);
        if (cost) rivals.set(pair, cost);
      }
      for (const [pair, cost] of rivals) costs.set(pair, cost);
      if (rivals.size > 0) {
        const challenger = argmin(rivals.keys(), pair => keyOf(pair, rivals.get(pair)[0], true));
        const baselineHope = keyOf(baseline, baselineCost[0], true)[0];
        if (keyOf(challenger, rivals.get(challenger)[0], true)[0] < baselineHope) {
          want = challenger;
        }
      }
    } else {
      // Unpriceable provisional baseline that failed without measurable cost: test the
      // next eligible shortlist rival so the scope cannot stall on a broken first-ranked pair.
      want = shortlist.find(pair => pair !== baseline && (records.get(pair)?.tests ?? 0) < TEST_RUNS) ?? null;
    }
  }

  return want;
}

function gateExplore({ summary, job, allowed }, want) {
  if (want === null) return null;
  const { mode, explore } = summary;
  // Observe mode reports what live mode would run, so its denial counts as permission here.
  const permitted = allowed || (mode === 'observe' && explore.reason === 'observe' && job.attempt === 1);
  if (!permitted) return job.attempt === 1 ? 'explore_denied' : 'attempt_not_first';
  if (!explore.turn || explore.in_flight !== 0) return 'no_turn';
  return null;
}

module.exports = {
  ADAPTIVE_REASONS,
  MAX_SUMMARY_BYTES,
  PRICE,
  baseOf,
  rate,
  score,
  selectAdaptive,
  validSummary,
};
