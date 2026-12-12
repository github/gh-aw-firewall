'use strict';

const { stripRedundantProviderPrefix } = require('./model-utils');
const { PROTOCOL_TO_CANONICAL_ENDPOINT } = require('./routing-catalogue');
const { toRouteCandidates, validateRouteResponse } = require('./routing-contract');
const { createRoutingError } = require('./routing-errors');
const { lookupTierInfo } = require('./routing-fallback-order');
const { runBoundedOperation } = require('./routing-planner');
const { passesStaticModelPreflight, rankTierFallbackPool } = require('./tier-selector-ranking');

const SELECT_MODEL_ROUTER_TIMEOUT_MS = 1_500;
const SELECT_MODEL_ROUTER_MAX_CONCURRENCY = 4;
const ROUTER_PROVIDER_MAP = Object.freeze({
  'github-copilot': Object.freeze({ prefix: 'github-copilot', aliases: Object.freeze(['copilot']) }),
  openai: Object.freeze({ prefix: 'openai', aliases: Object.freeze([]) }),
  anthropic: Object.freeze({ prefix: 'anthropic', aliases: Object.freeze([]) }),
  gemini: Object.freeze({ prefix: 'google', aliases: Object.freeze(['google', 'gemini']) }),
});
const VALID_ROUTER_MODEL_ID_RE = /^[^/]+\/[^/]+$/;
const NEUTRAL_SELECTOR_CONVERSATION = Object.freeze([
  Object.freeze({
    role: 'user',
    parts: Object.freeze([Object.freeze({ text: 'Neutral model selection.' })]),
  }),
]);

function toRouterCandidate(candidate) {
  const slash = candidate.model.indexOf('/');
  if (slash === -1) return null;
  const rawProvider = candidate.model.slice(0, slash);
  let modelName = candidate.model.slice(slash + 1);
  const mapping = Object.hasOwn(ROUTER_PROVIDER_MAP, rawProvider)
    ? ROUTER_PROVIDER_MAP[rawProvider]
    : null;
  const prefix = mapping ? mapping.prefix : rawProvider;
  if (mapping) {
    for (const alias of mapping.aliases) {
      modelName = stripRedundantProviderPrefix(modelName, alias);
    }
  }
  const routerModel = `${prefix}/${modelName}`;
  if (!VALID_ROUTER_MODEL_ID_RE.test(routerModel)) return null;
  return routerModel === candidate.model ? candidate : { ...candidate, model: routerModel };
}

async function selectRouterRankedCandidate({
  pool,
  objective,
  conversation = null,
  classification = null,
  routerClient,
  tryAcquireRouterSlot = null,
  routerTimeoutMs = SELECT_MODEL_ROUTER_TIMEOUT_MS,
  signal,
  policy,
  eligibilityRequest,
  pricingCatalogue,
  codingTiers,
}) {
  if (signal?.aborted) return null;
  const routeModels = toRouteCandidates(pool).map(toRouterCandidate).filter(Boolean);
  // The shipped cost tables rank explicit model and effort pairs.
  if (!routeModels.some(candidate => candidate.effort !== undefined)) return null;

  const release = tryAcquireRouterSlot ? tryAcquireRouterSlot() : () => {};
  if (!release) return null;

  try {
    const routeObjective = Object.freeze({ goal: 'cost', mode: objective });
    const routeConversation = Array.isArray(conversation) && conversation.length > 0
      ? conversation
      : NEUTRAL_SELECTOR_CONVERSATION;
    const routeRequest = {
      objective: routeObjective,
      conversation: routeConversation,
      models: routeModels,
      ...(classification === null ? {} : { classification }),
    };
    const routeTrace = Object.freeze({
      attributes: Object.freeze({
        'gh_aw_router.goal': routeObjective.goal,
        'gh_aw_router.mode': routeObjective.mode,
        'gh_aw_router.classification.present': classification !== null,
      }),
      describeResult: response => {
        const choice = validateRouteResponse(response, routeModels).ranked_choices[0];
        return {
          'gh_aw_router.selected.model': choice.model,
          ...(typeof choice.effort === 'string' ? { 'gh_aw_router.selected.effort': choice.effort } : {}),
        };
      },
    });
    const rawRoute = await runBoundedOperation(
      ({ signal: attemptSignal, timeoutMs }) =>
        routerClient.route(routeRequest, { signal: attemptSignal, timeoutMs, trace: routeTrace }),
      {
        signal,
        deadline: Date.now() + routerTimeoutMs,
        timeoutMs: routerTimeoutMs,
        timeoutError: () => createRoutingError('routing_timeout', 'Model selector router request timed out'),
      },
    );
    const route = validateRouteResponse(rawRoute, routeModels);
    for (const rankedChoice of route.ranked_choices) {
      const mapping = pool.byId[rankedChoice.id];
      if (!mapping) continue;
      if (!passesStaticModelPreflight(mapping.wireModel, mapping.provider, {
        policy,
        eligibilityRequest,
        pricingCatalogue,
      })) {
        continue;
      }
      const endpoint = mapping.protocol && Object.hasOwn(PROTOCOL_TO_CANONICAL_ENDPOINT, mapping.protocol)
        ? PROTOCOL_TO_CANONICAL_ENDPOINT[mapping.protocol]
        : null;
      const { tier } = lookupTierInfo(mapping.wireModel, mapping.provider, codingTiers);
      return Object.freeze({
        status: 'selected',
        provider: mapping.provider,
        wire_model: mapping.wireModel,
        endpoint,
        effort: Object.hasOwn(mapping.choice, 'effort') ? mapping.choice.effort : null,
        tier,
        selection_source: 'router',
      });
    }
    return null;
  } catch {
    return null;
  } finally {
    release();
  }
}

async function selectWithRouterFallback(options) {
  const {
    provider, pool, objective, classification, routerClient, signal,
    codingTiers, policy, eligibilityRequest, pricingCatalogue,
  } = options;
  const selection = objective !== 'default' && typeof routerClient?.route === 'function'
    ? await selectRouterRankedCandidate(options)
    : null;
  if (signal?.aborted) return null;
  if (selection) return selection;

  const [selected] = rankTierFallbackPool(pool, {
    objective,
    classification,
    codingTiers,
    policy,
    eligibilityRequest,
    pricingCatalogue,
    applyPreflight: true,
  });
  if (!selected) {
    return Object.freeze({ status: 'no_eligible_candidate', provider });
  }
  return Object.freeze({
    status: 'selected',
    provider: selected.provider,
    wire_model: selected.wireModel,
    endpoint: selected.endpoint,
    effort: selected.effort,
    tier: selected.tier,
    selection_source: 'tier_fallback',
  });
}

module.exports = {
  SELECT_MODEL_ROUTER_MAX_CONCURRENCY,
  SELECT_MODEL_ROUTER_TIMEOUT_MS,
  selectWithRouterFallback,
};
