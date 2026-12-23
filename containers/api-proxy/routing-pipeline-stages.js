'use strict';

const { selectAdaptive, validSummary } = require('./adaptive-select');
const { routingPairName } = require('./routing-candidates');
const { classifyRouting } = require('./routing-classify');
const {
  CLASSIFIER_ATTEMPT_TIMEOUT_MS, CLASSIFIER_MAX_ATTEMPTS, PURPOSE, computeRouterDeadline,
} = require('./routing-classifier-attempts');
const { createRoutingError, RoutingError } = require('./routing-errors');
const {
  ROUTER_METADATA, createFallbackCandidates, createGuardedSelection, resolveRouterFallback,
} = require('./routing-fallback-policy');
const { PLANNER_ATTEMPT_TIMEOUT_MS } = require('./routing-planner');
const { resolveAdaptiveLevel } = require('./routing-selection-receipts');
const { countCatalogueOverlap, createRoutingStages, validateRoutingDependencies } = require('./routing-stages');

async function planRoute(state, dependencies) {
  const { config, planner, catalogue, policy, loadConversation, executor, observer, routerIdentity, clock, random } = dependencies;
  const { eligibilityRequest, deadline, signal, stages } = state;
  validateRoutingDependencies(dependencies);
  const pool = await stages.getCandidates(catalogue, config, policy, eligibilityRequest);
  const conversation = await stages.getConversation(loadConversation, config.task.conversationFile);
  let rawCapabilities = null;
  let classification = null;
  let successfulClassifier = null;
  let degradedReason = null;
  let actualAttempts = 0;
  let route = null;
  let resolvedTopKRank = null;
  let fallbackReason = null;

  const routerDeadline = computeRouterDeadline(clock.now(), deadline);
  const routerStages = createRoutingStages({ signal, deadline: routerDeadline, clock, random });
  try {
    rawCapabilities = await routerStages.getCapabilities(planner, config, routerIdentity);
    state.catalogueOverlap = countCatalogueOverlap(rawCapabilities, pool.choices);
    // The final selection reserve is already outside routerDeadline.
    const classificationDeadline = routerDeadline - PLANNER_ATTEMPT_TIMEOUT_MS;
    const classificationStages = createRoutingStages({ signal, deadline: classificationDeadline, clock, random });
    try {
      const classified = await classifyRouting({
        conversation, pool, planner, executor, observer, eligibilityRequest, policy,
        callPlanner: classificationStages.callPlanner,
        signal, deadline: classificationDeadline, clock,
        attemptTimeoutMs: CLASSIFIER_ATTEMPT_TIMEOUT_MS, maxAttempts: CLASSIFIER_MAX_ATTEMPTS, purpose: PURPOSE,
        onAttempt: count => { actualAttempts = count; },
      });
      ({ classification, successfulClassifier, degradedReason, actualAttempts } = classified);
    } catch (error) {
      if (!(error instanceof RoutingError) ||
          !(error.code === 'routing_timeout' ||
            (error.code === 'router_unavailable' && error.cause?.code === 'ETIMEDOUT'))) throw error;
      degradedReason = 'routing_timeout';
    }

    ({ route, resolvedTopKRank } = await routerStages.getRoute(planner, config, pool, conversation, classification));
  } catch (error) {
    fallbackReason = resolveRouterFallback(error, { signal, clock, deadline });
    if (actualAttempts > 0 && degradedReason === null) degradedReason = fallbackReason;
    route = null;
    resolvedTopKRank = null;
  }
  Object.assign(state, {
    pool, conversation, rawCapabilities, classification, successfulClassifier,
    degradedReason, actualAttempts, route, resolvedTopKRank, fallbackReason,
  });
}

async function selectRoute(state, dependencies) {
  const { config, executor, clock, adaptive, priceRoute, codingTiers } = dependencies;
  const { pool, route, classification, eligibilityRequest, signal, deadline, stages } = state;
  const assertActive = () => {
    if (signal?.aborted) throw createRoutingError('routing_cancelled', 'Model routing was cancelled');
    if (clock.now() >= deadline) throw createRoutingError('routing_timeout', 'Model routing exceeded its deadline');
  };
  const {
    checkedChoices, checkChoice, selectFirstPassing, getPinnedPricingCatalogue, getFirstChoiceError,
  } = createGuardedSelection({ pool, executor, runPhase: stages.runPhase, eligibilityRequest, assertActive });

  const adaptiveLevel = adaptive
    ? resolveAdaptiveLevel(adaptive.summary, config.objective.mode, classification)
    : undefined;
  const hasValidSummary = Boolean(adaptive) && validSummary(adaptive.summary, adaptive.job, adaptiveLevel);
  let winner = null;
  let adaptiveReceipt = null;
  let adaptiveOrdinaryChoice = null;
  if (route && hasValidSummary) {
    // A repeated pair is represented by its first guard-passing router choice.
    const byPair = new Map();
    for (const { id } of route.ranked_choices) {
      const entry = pool.byId[id];
      const pair = routingPairName(entry);
      if (byPair.has(pair)) continue;
      const result = await checkChoice(entry.choice, ROUTER_METADATA);
      if (result.ok) byPair.set(pair, result);
    }
    if (byPair.size > 0) {
      assertActive();
      const [ordinaryPair, ordinaryWinner] = byPair.entries().next().value;
      adaptiveOrdinaryChoice = ordinaryWinner.choice;
      let candidateReceipt = null;
      try {
        candidateReceipt = selectAdaptive({
          summary: adaptive.summary,
          rank: [...byPair.keys()],
          ordinary: ordinaryPair,
          job: adaptive.job,
          price: (pair, tokens) => (byPair.has(pair)
            ? priceRoute(pool.byId[byPair.get(pair).choice.id], tokens, { catalogue: getPinnedPricingCatalogue() })
            : null),
          level: adaptiveLevel,
        });
      } catch {
        // Adaptive selection is optional. The ordinary pick below was already checked.
      }
      const adaptiveWinner = byPair.get(candidateReceipt?.selected);
      if (adaptiveWinner) {
        winner = { choice: adaptiveWinner.choice, selection: adaptiveWinner.selection };
        adaptiveReceipt = candidateReceipt;
      }
    }
  }

  if (!winner && route) {
    winner = await selectFirstPassing(route.ranked_choices.map(choice => ({
      choice, metadata: ROUTER_METADATA,
    })));
  }
  if (!winner) {
    if (!state.fallbackReason) state.fallbackReason = getFirstChoiceError()?.code || 'no_route';
    winner = await selectFirstPassing(createFallbackCandidates(pool, {
      objective: config.objective, classification, codingTiers, fallbackReason: state.fallbackReason,
    }));
  }
  if (!winner) {
    throw getFirstChoiceError() || createRoutingError('no_route', 'No eligible model passed selection guards');
  }

  assertActive();
  Object.assign(state, { winner, checkedChoices, hasValidSummary, adaptiveReceipt, adaptiveOrdinaryChoice });
}

module.exports = { planRoute, selectRoute };
