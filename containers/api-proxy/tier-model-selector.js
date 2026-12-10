'use strict';

const { getCatalogueLoader } = require('./catalogue-loader');
const {
  hasActiveAiCreditsBudget,
  hasVerifiedFallbackPricing,
} = require('./model-admission');
const { proxyEligibilityStore } = require('./model-eligibility');
const { NATIVE_PROVIDER_HOSTS, getReasoningScope } = require('./model-reasoning');
const { stripRedundantProviderPrefix } = require('./model-utils');
const {
  PROTOCOL_TO_CANONICAL_ENDPOINT,
  buildNormalizedCatalogueSnapshot,
  isNativeAdapter,
} = require('./routing-catalogue');
const { toRouteCandidates, validateRouteResponse } = require('./routing-contract');
const { createRoutingError } = require('./routing-errors');
const { DEFAULT_CODING_TIERS, lookupTierInfo } = require('./routing-fallback-order');
const { runBoundedOperation } = require('./routing-planner');
const {
  MAX_CANDIDATE_MODEL_PATTERNS,
  MAX_CANDIDATE_MODEL_PATTERN_LENGTH,
  MAX_SELECT_MODEL_BODY_BYTES,
  SELECTOR_OBJECTIVES,
  SELECT_MODEL_BODY_READ_TIMEOUT_MS,
  SelectModelValidationError,
  validateSelectModelRequest,
} = require('./tier-selector-validation');
const {
  buildSelectorCandidatePool,
  passesStaticModelPreflight,
  rankTierFallbackPool,
  resolveEffectiveFallbackObjective,
  selectTierFallbackCandidates,
} = require('./tier-selector-ranking');
const {
  rewriteProxyAutoBody,
  selectProxyAutoCandidates,
} = require('./tier-selector-proxy-auto');

const SUPPORTED_SELECTOR_PROVIDERS = Object.freeze(['copilot', 'openai', 'anthropic', 'gemini']);
const SELECTOR_NATIVE_PROVIDER_HOSTS = Object.freeze({
  ...NATIVE_PROVIDER_HOSTS,
  gemini: 'generativelanguage.googleapis.com',
});
const SELECT_MODEL_DISCOVERY_WAIT_MS = 5_000;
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
const snapshotCache = new WeakMap();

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

function getCachedNormalizedSnapshot({ provider, discoveredModels, runtimeModels, scope }) {
  const scopeKey = JSON.stringify(scope || null);
  const cached = snapshotCache.get(discoveredModels);
  if (
    cached &&
    cached.provider === provider &&
    cached.runtimeModels === runtimeModels &&
    cached.scopeKey === scopeKey
  ) {
    return cached.snapshot;
  }
  const snapshot = buildNormalizedCatalogueSnapshot({
    provider,
    discoveredModels,
    runtimeModels,
    scope,
  });
  snapshotCache.set(discoveredModels, { provider, runtimeModels, scopeKey, snapshot });
  return snapshot;
}

function isSupportedSelectorAdapter(adapter, provider) {
  if (!adapter || adapter.name !== provider || !SUPPORTED_SELECTOR_PROVIDERS.includes(provider)) {
    return false;
  }
  if (isNativeAdapter(adapter, provider)) return true;
  if (provider === 'copilot') {
    return adapter.getRoutingProviderIdentity?.() === 'github-copilot' &&
      adapter.getReflectionInfo?.()?.configured === true;
  }
  if (!Object.hasOwn(SELECTOR_NATIVE_PROVIDER_HOSTS, provider)) return false;
  if (typeof adapter.getTargetHost !== 'function') return false;
  const targetHost = adapter.getTargetHost();
  const targetScheme = adapter.getTargetScheme?.();
  if (
    typeof targetHost !== 'string' ||
    targetHost.toLowerCase() !== SELECTOR_NATIVE_PROVIDER_HOSTS[provider] ||
    (targetScheme !== undefined && targetScheme !== 'https')
  ) {
    return false;
  }
  if (provider === 'gemini') {
    // Native Gemini selection covers the verified static API-key path on
    // generativelanguage.googleapis.com without a custom base path or GCP OIDC/Vertex.
    const basePath = typeof adapter.getBasePath === 'function' ? adapter.getBasePath() : '';
    return typeof adapter.isEnabled === 'function' &&
      adapter.isEnabled() === true &&
      !adapter.getOidcProvider?.() &&
      (!basePath || basePath === '/');
  }
  // Native OpenAI/Anthropic OIDC adapters are configured before their first token
  // resolves (isEnabled() is temporarily false until OIDC initialization completes).
  return typeof adapter.isEnabled === 'function' &&
    (adapter.isEnabled() === true || Boolean(adapter.getOidcProvider?.()));
}

/**
 * Return the list of configured native/Copilot providers supported by
 * POST /select-model on this proxy instance, in deterministic canonical order.
 *
 * @param {Array<object>} adapters
 * @returns {string[]}
 */
function getSupportedSelectorProviders(adapters) {
  const list = Array.isArray(adapters) ? adapters : [];
  return SUPPORTED_SELECTOR_PROVIDERS.filter(provider => {
    const adapter = list.find(entry => entry?.name === provider);
    return isSupportedSelectorAdapter(adapter, provider);
  });
}

function emitSubagentSelection(recordSubagentSelection, role, result) {
  if (typeof recordSubagentSelection !== 'function') return;
  try {
    recordSubagentSelection({
      role,
      provider: result.provider,
      wire_model: result.wire_model,
      effort: result.effort,
      selection_source: result.selection_source,
    });
  } catch {
    // Observability must not change the selection result.
  }
}

/**
 * Execute a read-only POST /select-model lookup against the server's pinned
 * discovery state and policy without triggering upstream fetches, inference,
 * routing state writes, or credit debits.
 *
 * @param {object} request - Validated request from validateSelectModelRequest
 * @param {object} deps
 * @returns {Promise<object>}
 */
async function selectModelForManagement(request, deps) {
  const {
    getAdapters,
    getCachedModels,
    getRoutingModelMetadata = () => ({}),
    getProviderDiscoveryState,
    waitForProviderDiscovery,
    waitForPricingCatalogue = null,
    modelPolicy = null,
    discoveryWaitMs = SELECT_MODEL_DISCOVERY_WAIT_MS,
    codingTiers = DEFAULT_CODING_TIERS,
    eligibilityStore = proxyEligibilityStore,
    routerClient = null,
    tryAcquireRouterSlot = null,
    routerTimeoutMs = SELECT_MODEL_ROUTER_TIMEOUT_MS,
    getSubagentClassification = null,
    recordSubagentSelection = null,
    signal,
  } = deps;

  const { provider } = request;
  const adapters = getAdapters();
  const adapter = Array.isArray(adapters)
    ? adapters.find(entry => entry?.name === provider)
    : null;

  if (!isSupportedSelectorAdapter(adapter, provider)) {
    return Object.freeze({
      status: 'unsupported_provider',
      provider,
    });
  }

  let discoveryState = getProviderDiscoveryState(provider);
  if (discoveryState === 'pending') {
    discoveryState = await waitForProviderDiscovery(provider, discoveryWaitMs);
  }
  if (discoveryState !== 'ready') {
    return Object.freeze({
      status: 'catalog_unavailable',
      provider,
      discovery_state: discoveryState,
    });
  }

  if (typeof waitForPricingCatalogue === 'function') {
    await waitForPricingCatalogue();
  }
  if (signal?.aborted) return null;

  const info = adapter.getReflectionInfo?.();
  const cacheKey = info && info.models_cache_key !== undefined && info.models_cache_key !== null
    ? info.models_cache_key
    : provider;
  const cached = getCachedModels() || {};
  const discoveredModels = cached[cacheKey];
  if (!Array.isArray(discoveredModels)) {
    return Object.freeze({
      status: 'catalog_unavailable',
      provider,
      discovery_state: 'failed',
    });
  }

  const runtimeMetadata = getRoutingModelMetadata() || {};
  const runtimeModels = Array.isArray(runtimeMetadata[provider]) ? runtimeMetadata[provider] : [];
  const scope = getReasoningScope(
    provider,
    adapter.getTargetHost?.(),
    adapter.getTargetScheme?.(),
  );
  const catalogue = getCachedNormalizedSnapshot({
    provider,
    discoveredModels,
    runtimeModels,
    scope,
  });

  const policy = modelPolicy || {};
  const built = buildSelectorCandidatePool({
    catalogue,
    policy,
    candidateModels: request.candidateModels,
    endpoints: request.endpoints,
    supportedEfforts: request.supportedEfforts,
    allowNoEffort: request.allowNoEffort,
    effortOverride: request.effortOverride,
    eligibilityStore,
    eligibilityScope: scope,
    allowEmptySupportedEfforts: true,
    allowSelectorEndpoints: true,
    requiresTools: true,
  });

  if (!built) {
    return Object.freeze({
      status: 'no_eligible_candidate',
      provider,
    });
  }

  const pricingCatalogue = getCatalogueLoader().capture();
  const stagedSubagent = request.role && typeof getSubagentClassification === 'function'
    ? getSubagentClassification(request.role)
    : null;
  const matchedSubagent = stagedSubagent && stagedSubagent.provider === provider
    ? stagedSubagent
    : null;
  const matchedClassification = matchedSubagent?.classification ?? null;

  let selection = null;
  if (request.objective !== 'default' && typeof routerClient?.route === 'function') {
    selection = await selectRouterRankedCandidate({
      pool: built.pool,
      objective: request.objective,
      conversation: matchedSubagent?.conversation ?? null,
      classification: matchedClassification,
      routerClient,
      tryAcquireRouterSlot,
      routerTimeoutMs,
      signal,
      policy,
      eligibilityRequest: built.eligibilityRequest,
      pricingCatalogue,
      codingTiers,
    });
  }

  if (signal?.aborted) return null;

  if (!selection) {
    const candidates = rankTierFallbackPool(built.pool, {
      objective: request.objective,
      classification: matchedClassification,
      codingTiers,
      policy,
      eligibilityRequest: built.eligibilityRequest,
      pricingCatalogue,
      applyPreflight: true,
    });

    if (candidates.length === 0) {
      return Object.freeze({
        status: 'no_eligible_candidate',
        provider,
      });
    }

    const selected = candidates[0];
    selection = Object.freeze({
      status: 'selected',
      provider: selected.provider,
      wire_model: selected.wireModel,
      endpoint: selected.endpoint,
      effort: selected.effort,
      tier: selected.tier,
      selection_source: 'tier_fallback',
    });
  }

  if (matchedSubagent) {
    emitSubagentSelection(recordSubagentSelection, request.role, selection);
  }
  return selection;
}

module.exports = {
  MAX_CANDIDATE_MODEL_PATTERNS,
  MAX_CANDIDATE_MODEL_PATTERN_LENGTH,
  MAX_SELECT_MODEL_BODY_BYTES,
  SELECTOR_OBJECTIVES,
  SELECT_MODEL_BODY_READ_TIMEOUT_MS,
  SELECT_MODEL_DISCOVERY_WAIT_MS,
  SELECT_MODEL_ROUTER_MAX_CONCURRENCY,
  SELECT_MODEL_ROUTER_TIMEOUT_MS,
  SUPPORTED_SELECTOR_PROVIDERS,
  SelectModelValidationError,
  getSupportedSelectorProviders,
  hasActiveAiCreditsBudget,
  hasVerifiedFallbackPricing,
  isSupportedSelectorAdapter,
  passesStaticModelPreflight,
  rankTierFallbackPool,
  resolveEffectiveFallbackObjective,
  rewriteProxyAutoBody,
  selectModelForManagement,
  selectProxyAutoCandidates,
  selectTierFallbackCandidates,
  validateSelectModelRequest,
};
