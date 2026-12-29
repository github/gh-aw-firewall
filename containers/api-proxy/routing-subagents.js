'use strict';

const { pinRequestEligibility, proxyEligibilityStore } = require('./model-eligibility');
const { CLASSIFIER_MAX_ATTEMPTS } = require('./routing-classifier-attempts');
const { validateSubagents } = require('./routing-contract');
const { recordSubagentClassification } = require('./routing-observation-records');
const { createSystemClock, runBoundedOperation } = require('./routing-planner');
const { createRoutingStages, deepFreezeJson } = require('./routing-stages');
const { createAttemptReservation } = require('./routing-subagent-budget');
const { classifyErrorReason, classifyStagedRoles } = require('./routing-subagent-workers');

const SUBAGENT_CLASSIFICATION_CONCURRENCY = 4;
const SUBAGENT_STARTUP_TIMEOUT_MS = 30_000;
const SUBAGENT_CLASSIFIER_ATTEMPT_TIMEOUT_MS = 15_000;
const SUBAGENT_CAPABILITIES_OBJECTIVE = Object.freeze({ goal: 'cost', mode: 'auto' });

function normalizeStagedRoles(raw) {
  const validated = validateSubagents(raw);
  return Object.entries(validated).map(([role, entry]) => Object.freeze({
    role,
    provider: entry.provider,
    conversation: deepFreezeJson(entry.conversation),
  }));
}

function recordDegradedRoles(observer, staged, degradedReason, clock, startedAt) {
  for (const item of staged) {
    recordSubagentClassification(observer, {
      ...item,
      classification: null,
      successfulClassifier: null,
      degradedReason,
      actualAttempts: 0,
      clock,
      startedAt,
    });
  }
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

  function setClassification({ role, provider, conversation }, classification) {
    cache.set(role, Object.freeze({
      provider,
      conversation,
      classification: classification === null ? null : deepFreezeJson(classification),
    }));
  }

  if (initialSubagents !== undefined) {
    try {
      preloadedRoles = normalizeStagedRoles(initialSubagents);
      for (const item of preloadedRoles) {
        setClassification(item, null);
      }
    } catch {
      preloadedRoles = null;
    }
  }

  async function execute(options = {}) {
    const { signal, jobDeadlineMs, waitForProvider } = options;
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
        setClassification(item, null);
      }
    }

    const startedAt = clock.now();
    const jobDeadline = Number.isFinite(jobDeadlineMs) ? jobDeadlineMs : Infinity;
    const deadline = Math.min(startedAt + startupTimeoutMs, jobDeadline);
    if (signal?.aborted || startedAt >= deadline) {
      const reason = signal?.aborted ? 'routing_cancelled' : 'routing_timeout';
      recordDegradedRoles(observer, staged, reason, clock, startedAt);
      return Object.freeze({ status: 'degraded' });
    }

    const stages = createRoutingStages({ signal, deadline, clock, random });
    try {
      if (waitForProvider) {
        const providers = [...new Set(staged.map(item => item.provider))];
        await runBoundedOperation(() => Promise.all(providers.map(waitForProvider)), {
          signal, deadline, clock, timeoutMs: Infinity,
        });
      }
      await stages.getCapabilities(planner, { objective: SUBAGENT_CAPABILITIES_OBJECTIVE }, routerIdentity);
    } catch (error) {
      const reason = classifyErrorReason(error, 'router_unavailable');
      recordDegradedRoles(observer, staged, reason, clock, startedAt);
      return Object.freeze({ status: 'degraded' });
    }

    const eligibilityRequest = { awfEligibility: eligibilityStore.pin(), awfEligibilityScope: eligibilityScope };
    pinRequestEligibility(eligibilityRequest);
    return classifyStagedRoles(staged, {
      stages, catalogue, eligibilityRequest, policy, planner, executor, observer, signal, deadline,
      clock, attemptTimeoutMs, maxAttempts, concurrency, setClassification,
      reserveAttempt: createAttemptReservation(getMaxRunsState, getReservedRuns),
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
