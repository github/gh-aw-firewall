'use strict';

const { getCatalogueLoader } = require('./catalogue-loader');
const {
  hasActiveAiCreditsBudget,
  hasVerifiedFallbackPricing,
} = require('./model-admission');
const { proxyEligibilityStore } = require('./model-eligibility');
const { NATIVE_PROVIDER_HOSTS } = require('./model-reasoning');
const { isNativeAdapter } = require('./routing-catalogue');
const { DEFAULT_CODING_TIERS } = require('./routing-fallback-order');
const { SELECT_MODEL_DISCOVERY_WAIT_MS, discoverSelectorCatalogue } = require('./tier-selector-discovery');
const {
  SELECT_MODEL_ROUTER_MAX_CONCURRENCY,
  SELECT_MODEL_ROUTER_TIMEOUT_MS,
  selectWithRouterFallback,
} = require('./tier-selector-router');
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
    modelPolicy = null,
    codingTiers = DEFAULT_CODING_TIERS,
    eligibilityStore = proxyEligibilityStore,
    getSubagentClassification = null,
    recordSubagentSelection = null,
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

  const discovery = await discoverSelectorCatalogue(provider, adapter, deps);
  if (discovery?.status !== 'ready') return discovery;

  const policy = modelPolicy || {};
  const built = buildSelectorCandidatePool({
    catalogue: discovery.catalogue,
    policy,
    candidateModels: request.candidateModels,
    endpoints: request.endpoints,
    supportedEfforts: request.supportedEfforts,
    allowNoEffort: request.allowNoEffort,
    effortOverride: request.effortOverride,
    eligibilityStore,
    eligibilityScope: discovery.scope,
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
  const selection = await selectWithRouterFallback({
    provider,
    pool: built.pool,
    objective: request.objective,
    conversation: matchedSubagent?.conversation ?? null,
    classification: matchedSubagent?.classification ?? null,
    routerClient: deps.routerClient,
    tryAcquireRouterSlot: deps.tryAcquireRouterSlot,
    routerTimeoutMs: deps.routerTimeoutMs,
    signal: deps.signal,
    policy,
    eligibilityRequest: built.eligibilityRequest,
    pricingCatalogue,
    codingTiers,
  });

  if (matchedSubagent && selection?.status === 'selected') {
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
