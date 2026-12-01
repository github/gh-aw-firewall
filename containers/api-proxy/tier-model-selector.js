'use strict';

const {
  hasActiveAiCreditsBudget,
  hasVerifiedFallbackPricing,
} = require('./model-admission');
const { proxyEligibilityStore } = require('./model-eligibility');
const { NATIVE_PROVIDER_HOSTS, getReasoningScope } = require('./model-reasoning');
const {
  buildNormalizedCatalogueSnapshot,
  isNativeAdapter,
} = require('./routing-catalogue');
const { DEFAULT_CODING_TIERS } = require('./routing-fallback-order');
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
const snapshotCache = new WeakMap();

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

  const candidates = selectTierFallbackCandidates({
    catalogue,
    policy: modelPolicy || {},
    candidateModels: request.candidateModels,
    endpoints: request.endpoints,
    supportedEfforts: request.supportedEfforts,
    allowNoEffort: request.allowNoEffort,
    effortOverride: request.effortOverride,
    objective: request.objective,
    codingTiers,
    eligibilityStore,
    eligibilityScope: scope,
    allowEmptySupportedEfforts: true,
    allowSelectorEndpoints: true,
    requiresTools: true,
  });

  if (candidates.length === 0) {
    return Object.freeze({
      status: 'no_eligible_candidate',
      provider,
    });
  }

  const selected = candidates[0];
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
  MAX_CANDIDATE_MODEL_PATTERNS,
  MAX_CANDIDATE_MODEL_PATTERN_LENGTH,
  MAX_SELECT_MODEL_BODY_BYTES,
  SELECTOR_OBJECTIVES,
  SELECT_MODEL_BODY_READ_TIMEOUT_MS,
  SELECT_MODEL_DISCOVERY_WAIT_MS,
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
