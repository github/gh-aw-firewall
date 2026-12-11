'use strict';

const { classifyRouting } = require('./routing-classify');
const { PURPOSE } = require('./routing-classifier-attempts');
const { RoutingError } = require('./routing-errors');
const { recordSubagentClassification } = require('./routing-observation-records');

function classifyErrorReason(error, fallback) {
  if (error instanceof RoutingError) return error.code;
  if (error?.code === 'ETIMEDOUT') return 'routing_timeout';
  return fallback;
}

async function buildProviderPools(staged, { stages, catalogue, policy, eligibilityRequest }) {
  const providers = [...new Set(staged.map(item => item.provider))];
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

async function classifyOneRole(item, pools, {
  stages, planner, executor, observer, eligibilityRequest, policy, signal, deadline, clock,
  attemptTimeoutMs, maxAttempts, reserveAttempt, setClassification,
}) {
  const startedAt = clock.now();
  let classification = null;
  let successfulClassifier = null;
  let degradedReason = null;
  let actualAttempts = 0;

  const providerPool = pools.get(item.provider);
  if (signal?.aborted) {
    degradedReason = 'routing_cancelled';
  } else if (clock.now() >= deadline) {
    degradedReason = 'routing_timeout';
  } else if (!providerPool?.ok) {
    degradedReason = providerPool?.reason || 'provider_unavailable';
  } else {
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
        reserveAttempt,
      });
      ({ classification, successfulClassifier, degradedReason, actualAttempts } = classified);
    } catch (error) {
      degradedReason = classifyErrorReason(error, 'provider_unavailable');
    }
  }

  if (!signal?.aborted) setClassification(item, classification);
  recordSubagentClassification(observer, {
    ...item, classification, successfulClassifier, degradedReason, actualAttempts, clock, startedAt,
  });
  return classification !== null;
}

async function classifyStagedRoles(staged, context) {
  const pools = await buildProviderPools(staged, context);
  const workerCount = Math.max(1, Math.min(context.concurrency, staged.length));
  let nextIndex = 0;
  let anyDegraded = false;
  const worker = async () => {
    while (nextIndex < staged.length) {
      const ok = await classifyOneRole(staged[nextIndex++], pools, context);
      if (!ok) anyDegraded = true;
    }
  };
  await Promise.all(Array.from({ length: workerCount }, worker));
  return Object.freeze({ status: anyDegraded ? 'degraded' : 'ready' });
}

module.exports = { classifyErrorReason, classifyStagedRoles };
