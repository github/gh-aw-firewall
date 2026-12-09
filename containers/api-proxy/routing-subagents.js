'use strict';

const { pinRequestEligibility, proxyEligibilityStore } = require('./model-eligibility');
const { classifyRouting } = require('./routing-classify');
const { CLASSIFIER_MAX_ATTEMPTS, PURPOSE } = require('./routing-classifier-attempts');
const { validateSubagents } = require('./routing-contract');
const { RoutingError } = require('./routing-errors');
const { recordSubagentClassification } = require('./routing-observation-records');
const { createSystemClock } = require('./routing-planner');
const { createRoutingStages, deepFreezeJson } = require('./routing-stages');

const SUBAGENT_CLASSIFICATION_CONCURRENCY = 4;
const SUBAGENT_STARTUP_TIMEOUT_MS = 30_000;
const SUBAGENT_CLASSIFIER_ATTEMPT_TIMEOUT_MS = 15_000;
const SUBAGENT_CAPABILITIES_OBJECTIVE = Object.freeze({ goal: 'cost', mode: 'auto' });

function classifyErrorReason(error, fallback) {
  if (error instanceof RoutingError) return error.code;
  if (error?.code === 'ETIMEDOUT') return 'routing_timeout';
  return fallback;
}

function freezeCacheEntry(provider, conversation, classification) {
  return Object.freeze({
    provider,
    conversation,
    classification: classification === null ? null : deepFreezeJson(classification),
  });
}

function normalizeStagedRoles(raw) {
  const validated = validateSubagents(raw);
  return Object.entries(validated).map(([role, entry]) => Object.freeze({
    role,
    provider: entry.provider,
    conversation: deepFreezeJson(entry.conversation),
  }));
}

function createSubagentClassifier(dependencies) {
  const {
    subagentsFile,
    initialSubagents,
    planner,
    catalogue,
    policy = {},
    loadSubagents,
    executor,
    observer,
    routerIdentity = {},
    clock = createSystemClock(),
    random = Math.random,
    eligibilityStore = proxyEligibilityStore,
    eligibilityScope,
    getMaxRunsState,
    getReservedRuns = () => 1,
    concurrency = SUBAGENT_CLASSIFICATION_CONCURRENCY,
    startupTimeoutMs = SUBAGENT_STARTUP_TIMEOUT_MS,
    attemptTimeoutMs = SUBAGENT_CLASSIFIER_ATTEMPT_TIMEOUT_MS,
    maxAttempts = CLASSIFIER_MAX_ATTEMPTS,
  } = dependencies;

  const cache = new Map();
  let preloadedRoles = null;
  let runPromise;

  if (initialSubagents !== undefined) {
    try {
      preloadedRoles = normalizeStagedRoles(initialSubagents);
      for (const item of preloadedRoles) {
        cache.set(item.role, freezeCacheEntry(item.provider, item.conversation, null));
      }
    } catch {
      preloadedRoles = null;
    }
  }

  async function buildProviderPools(providers, stages, eligibilityRequest) {
    const pools = new Map();
    await Promise.all(providers.map(async provider => {
      try {
        const pool = await stages.getCandidates(catalogue, { provider }, policy, eligibilityRequest);
        pools.set(provider, { ok: true, pool });
      } catch (error) {
        pools.set(provider, { ok: false, reason: classifyErrorReason(error, 'provider_unavailable') });
      }
    }));
    return pools;
  }

  function hasRemainingRunBudget(inFlight) {
    const state = typeof getMaxRunsState === 'function' ? getMaxRunsState() : null;
    if (!state || !Number.isInteger(state.maxRuns)) return true;
    const reserve = Math.max(0, Number(getReservedRuns()) || 0);
    return (state.invocationCount + inFlight + reserve) < state.maxRuns;
  }

  async function classifyOneRole(item, { pools, stages, eligibilityRequest, signal, deadline, budget }) {
    const startedAt = clock.now();
    let classification = null;
    let successfulClassifier = null;
    let degradedReason = null;
    let actualAttempts = 0;

    if (signal?.aborted) {
      degradedReason = 'routing_cancelled';
    } else if (clock.now() >= deadline) {
      degradedReason = 'routing_timeout';
    } else if (!hasRemainingRunBudget(budget.inFlight)) {
      degradedReason = 'max_runs_reserved';
    } else {
      const providerPool = pools.get(item.provider);
      if (!providerPool?.ok) {
        degradedReason = providerPool?.reason || 'provider_unavailable';
      } else {
        budget.inFlight++;
        try {
          const classified = await classifyRouting({
            conversation: item.conversation,
            pool: providerPool.pool,
            planner,
            executor,
            observer,
            eligibilityRequest,
            policy,
            callPlanner: stages.callPlanner,
            signal,
            deadline,
            clock,
            attemptTimeoutMs,
            maxAttempts,
            purpose: PURPOSE,
            onAttempt: count => { actualAttempts = count; },
          });
          ({ classification, successfulClassifier, degradedReason, actualAttempts } = classified);
        } catch (error) {
          classification = null;
          degradedReason = classifyErrorReason(error, 'provider_unavailable');
        } finally {
          budget.inFlight--;
        }
      }
    }

    if (!signal?.aborted) {
      cache.set(item.role, freezeCacheEntry(item.provider, item.conversation, classification));
    }
    recordSubagentClassification(observer, {
      role: item.role,
      provider: item.provider,
      classification,
      successfulClassifier,
      conversation: item.conversation,
      degradedReason,
      actualAttempts,
      clock,
      startedAt,
    });
    return classification !== null;
  }

  async function execute(options = {}) {
    const { signal, jobDeadlineMs } = options;
    let staged = preloadedRoles;
    if (!staged) {
      try {
        const loaded = await loadSubagents(subagentsFile, { signal });
        staged = normalizeStagedRoles(loaded);
      } catch {
        return Object.freeze({ status: 'degraded' });
      }
      // Seed every staged role immediately so timeout or failure always retains its conversation.
      for (const item of staged) {
        cache.set(item.role, freezeCacheEntry(item.provider, item.conversation, null));
      }
    }

    const startedAt = clock.now();
    const jobDeadline = Number.isFinite(jobDeadlineMs) ? jobDeadlineMs : Infinity;
    const deadline = Math.min(startedAt + startupTimeoutMs, jobDeadline);
    if (signal?.aborted || startedAt >= deadline) {
      const reason = signal?.aborted ? 'routing_cancelled' : 'routing_timeout';
      for (const item of staged) {
        recordSubagentClassification(observer, {
          role: item.role,
          provider: item.provider,
          classification: null,
          successfulClassifier: null,
          conversation: item.conversation,
          degradedReason: reason,
          actualAttempts: 0,
          clock,
          startedAt,
        });
      }
      return Object.freeze({ status: 'degraded' });
    }

    const stages = createRoutingStages({ signal, deadline, clock, random });
    try {
      await stages.getCapabilities(planner, { objective: SUBAGENT_CAPABILITIES_OBJECTIVE }, routerIdentity);
    } catch (error) {
      const reason = classifyErrorReason(error, 'router_unavailable');
      for (const item of staged) {
        recordSubagentClassification(observer, {
          role: item.role,
          provider: item.provider,
          classification: null,
          successfulClassifier: null,
          conversation: item.conversation,
          degradedReason: reason,
          actualAttempts: 0,
          clock,
          startedAt,
        });
      }
      return Object.freeze({ status: 'degraded' });
    }

    const eligibilityRequest = { awfEligibility: eligibilityStore.pin(), awfEligibilityScope: eligibilityScope };
    pinRequestEligibility(eligibilityRequest);
    const providers = [...new Set(staged.map(item => item.provider))];
    const pools = await buildProviderPools(providers, stages, eligibilityRequest);

    const workerCount = Math.max(1, Math.min(concurrency, staged.length));
    const budget = { inFlight: 0 };
    let nextIndex = 0;
    let anyDegraded = false;
    const worker = async () => {
      while (nextIndex < staged.length) {
        const current = staged[nextIndex++];
        const ok = await classifyOneRole(current, { pools, stages, eligibilityRequest, signal, deadline, budget });
        if (!ok) anyDegraded = true;
      }
    };
    await Promise.all(Array.from({ length: workerCount }, worker));

    return Object.freeze({
      status: anyDegraded ? 'degraded' : 'ready',
    });
  }

  return Object.freeze({
    run(options) {
      if (!runPromise) runPromise = execute(options);
      return runPromise;
    },
    get(role) {
      return typeof role === 'string' && cache.has(role) ? cache.get(role) : null;
    },
    entries() {
      return Object.freeze(Array.from(cache.entries(), ([role, entry]) => Object.freeze([role, entry])));
    },
  });
}

module.exports = {
  SUBAGENT_CLASSIFICATION_CONCURRENCY,
  SUBAGENT_CLASSIFIER_ATTEMPT_TIMEOUT_MS,
  SUBAGENT_STARTUP_TIMEOUT_MS,
  createSubagentClassifier,
};
