'use strict';

const { getCatalogueLoader } = require('./catalogue-loader');
const { checkModelPricing, resolveModelPricing } = require('./guards/ai-credits-guard');
const { parseAiCreditsConfig } = require('./guards/ai-credits/config');
const { getModelMultiplierCapBlockState } = require('./guards/max-model-multiplier-guard');
const { getModelPolicyBlockState, isModelPermittedByPolicy } = require('./guards/model-policy-guard');
const { getRetiredModelBlockState } = require('./guards/retired-model-guard');
const { evaluateModelEligibility, pinRequestEligibility, proxyEligibilityStore } = require('./model-eligibility');
const { NATIVE_PROVIDER_HOSTS, getReasoningScope } = require('./model-reasoning');
const {
  ROUTING_ENDPOINT_PROTOCOLS,
  ROUTING_SUPPORTED_EFFORTS,
  buildRoutingCandidates,
  normalizeRoutingAllowNoEffort,
  normalizeRoutingEffortOverride,
  normalizeRoutingEndpoints,
  normalizeRoutingSupportedEfforts,
} = require('./routing-candidates');
const {
  appendModelParameters,
  extractQueryEffort,
  extractBodyEffort,
  applyBodyEffort,
} = require('./model-parameters');
const {
  PROTOCOL_TO_CANONICAL_ENDPOINT,
  buildNormalizedCatalogueSnapshot,
  isNativeAdapter,
} = require('./routing-catalogue');
const { RoutingError } = require('./routing-errors');
const { DEFAULT_CODING_TIERS, orderFallbackChoices } = require('./routing-fallback-order');

const SUPPORTED_SELECTOR_PROVIDERS = Object.freeze(['copilot', 'openai', 'anthropic']);
const SELECTOR_OBJECTIVES = Object.freeze(['default', 'balanced', 'economy', 'robust', 'auto']);
const VALID_ENDPOINTS = Object.freeze(Object.keys(ROUTING_ENDPOINT_PROTOCOLS));
const VALID_OBJECTIVE_SET = new Set(SELECTOR_OBJECTIVES);
const SELECT_MODEL_ALLOWED_KEYS = new Set([
  'provider',
  'endpoints',
  'candidate_models',
  'supported_efforts',
  'allow_no_effort',
  'effort_override',
  'objective',
]);

const MAX_PROVIDER_LENGTH = 64;
const MAX_CANDIDATE_MODEL_PATTERNS = 64;
const MAX_CANDIDATE_MODEL_PATTERN_LENGTH = 128;
const MAX_SELECT_MODEL_BODY_BYTES = 16 * 1024;
const SELECT_MODEL_BODY_READ_TIMEOUT_MS = 5_000;
const SELECT_MODEL_DISCOVERY_WAIT_MS = 5_000;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const EMPTY_CANDIDATES = Object.freeze([]);
const NON_VERIFIED_PRICING_SOURCES = new Set([
  'dynamic_selector_fallback',
  'configured_default',
  'median_estimate',
  'builtin_fallback',
]);
const snapshotCache = new WeakMap();

class SelectModelValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SelectModelValidationError';
    this.statusCode = 400;
    this.type = 'invalid_request_error';
  }
}

function readAiCreditsConfigReadOnly() {
  try {
    const config = parseAiCreditsConfig({
      initialized: false,
      rawMax: undefined,
      rawDefault: undefined,
      rawHardCap: undefined,
      parsed: null,
    });
    // Force defaultPricing getter evaluation here so invalid config is detected
    // without invoking throwAccountingFailure and latching global pricingFailure.
    void config.defaultPricing;
    return { valid: true, config };
  } catch {
    return { valid: false, config: null };
  }
}

/**
 * Side-effect-free check for whether an AI-credit budget is active, using the
 * same exact-decimal parser as accounting so tiny positive limits such as
 * `1e-350` are preserved.
 *
 * @returns {boolean}
 */
function hasActiveAiCreditsBudget() {
  const { valid, config } = readAiCreditsConfigReadOnly();
  return !valid || config.exactMax !== null;
}

function isVerifiedTariffResolution(resolution) {
  if (
    !resolution ||
    resolution.estimate ||
    resolution.usedFallbackPricing === true ||
    NON_VERIFIED_PRICING_SOURCES.has(resolution.source)
  ) {
    return false;
  }
  if (resolution.componentSources && typeof resolution.componentSources === 'object') {
    for (const component of Object.values(resolution.componentSources)) {
      if (
        component &&
        (NON_VERIFIED_PRICING_SOURCES.has(component.source) || component.unavailable === true)
      ) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Side-effect-free check for verified model-specific fallback pricing when
 * AWF_MAX_AI_CREDITS is active. Both default and highest pricing tiers must
 * resolve from verified model-specific sources (rejecting median estimates,
 * configured defaults, dynamic-selector fallbacks, and built-in fallbacks).
 *
 * @param {string} wireModel
 * @param {string} provider
 * @param {object} [pricingOptions]
 * @returns {boolean}
 */
function hasVerifiedFallbackPricing(wireModel, provider, pricingOptions = {}) {
  if (!wireModel) return true;
  const opts = { ...pricingOptions, quiet: true, allowMedianEstimate: false };
  try {
    const defaultTier = resolveModelPricing(wireModel, undefined, provider, 0, opts);
    if (!isVerifiedTariffResolution(defaultTier)) return false;
    const highestTier = resolveModelPricing(wireModel, undefined, provider, Number.MAX_SAFE_INTEGER, opts);
    return isVerifiedTariffResolution(highestTier);
  } catch (error) {
    if (error?.code !== 'pricing_resolution_error') throw error;
    return false;
  }
}

/**
 * Evaluate read-only per-model static admission and preflight predicates.
 * Honors an existing latched pricing failure without setting or clearing it,
 * never invokes live dispatch guards, and never debits credits.
 *
 * @param {string} wireModel
 * @param {string} provider
 * @param {object} [options]
 * @returns {boolean}
 */
function passesStaticModelPreflight(wireModel, provider, options = {}) {
  const {
    policy = null,
    eligibilityRequest = {},
    pricingCatalogue,
    runtimeCatalog,
  } = options;

  if (getRetiredModelBlockState(wireModel, provider, { inputMode: 'native' })) {
    return false;
  }

  const hasExplicitPolicy = Boolean(
    policy && (policy.allowedModels?.length || policy.disallowedModels?.length),
  );
  if (hasExplicitPolicy) {
    if (!isModelPermittedByPolicy(
      wireModel,
      policy.allowedModels ?? null,
      policy.disallowedModels ?? null,
      provider,
    )) {
      return false;
    }
  } else if (getModelPolicyBlockState(wireModel, provider)) {
    return false;
  }

  if (getModelMultiplierCapBlockState(wireModel, provider)) {
    return false;
  }

  const { valid: pricingConfigValid, config: pricingConfig } = readAiCreditsConfigReadOnly();
  if (!pricingConfigValid || checkModelPricing(null)) {
    return false;
  }

  const pricingOptions = {
    ...(pricingCatalogue !== undefined ? { catalogue: pricingCatalogue } : {}),
    ...(runtimeCatalog !== undefined ? { runtimeCatalog } : {}),
  };
  if (pricingConfig.exactMax !== null) {
    if (!hasVerifiedFallbackPricing(wireModel, provider, pricingOptions)) {
      return false;
    }
  } else {
    try {
      resolveModelPricing(wireModel, undefined, provider, 0, {
        ...pricingOptions,
        quiet: true,
        allowMedianEstimate: false,
      });
    } catch (error) {
      if (error?.code !== 'pricing_resolution_error') throw error;
      return false;
    }
  }

  return evaluateModelEligibility(wireModel, provider, eligibilityRequest, { inputMode: 'native' }).admitted;
}

function resolveEffectiveFallbackObjective(objective, classification) {
  if (typeof objective === 'string') return objective;
  if (!objective || typeof objective !== 'object') return 'default';
  const effectiveMode = objective.mode === 'auto' &&
    classification?.mode && classification.mode !== 'unknown'
    ? classification.mode
    : objective.mode;
  return { ...objective, mode: effectiveMode };
}

/**
 * Rank a candidate pool in deterministic coding-tier fallback order and
 * optionally filter every entry through the read-only static preflight checks.
 * Returns the full guarded ranked list so proxy callers can walk retries
 * within the same eligible pool.
 *
 * @param {{ choices: Array<object>, byId: Record<string, object> }} pool
 * @param {object} [options]
 * @returns {ReadonlyArray<object>}
 */
function rankTierFallbackPool(pool, options = {}) {
  const {
    objective = 'default',
    classification = null,
    codingTiers = DEFAULT_CODING_TIERS,
    policy = null,
    eligibilityRequest = {},
    runtimeCatalog,
    applyPreflight = true,
  } = options;

  const effectiveObjective = resolveEffectiveFallbackObjective(objective, classification);
  const ordered = orderFallbackChoices(pool, { objective: effectiveObjective, codingTiers });
  const pricingCatalogue = applyPreflight
    ? (Object.hasOwn(options, 'pricingCatalogue') ? options.pricingCatalogue : getCatalogueLoader().capture())
    : undefined;

  const ranked = [];
  for (const entry of ordered) {
    const mapping = pool.byId?.[entry.choice.id] || null;
    const provider = mapping?.provider || null;
    if (applyPreflight && !passesStaticModelPreflight(entry.wireModel, provider, {
      policy,
      eligibilityRequest,
      pricingCatalogue,
      runtimeCatalog,
    })) {
      continue;
    }
    const endpoint = mapping?.protocol && Object.hasOwn(PROTOCOL_TO_CANONICAL_ENDPOINT, mapping.protocol)
      ? PROTOCOL_TO_CANONICAL_ENDPOINT[mapping.protocol]
      : null;
    ranked.push(Object.freeze({
      choice: entry.choice,
      mapping,
      provider,
      wireModel: entry.wireModel,
      endpoint,
      effort: Object.hasOwn(entry.choice, 'effort') ? entry.choice.effort : null,
      tier: entry.tier,
      releaseDate: entry.releaseDate,
    }));
  }
  return Object.freeze(ranked);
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

/**
 * Run the shared read-only admission, effort/protocol, preflight, and
 * coding-tier fallback selection core over a normalized catalogue snapshot.
 *
 * Returns the full guarded ranked array (`[]` when no candidate passes) so
 * both single-pick endpoints and proxy retry loops share the exact same pool
 * and ordering.
 *
 * @param {object} options
 * @returns {ReadonlyArray<object>}
 */
function selectTierFallbackCandidates(options) {
  const {
    catalogue,
    policy = {},
    candidateModels = null,
    endpoints,
    supportedEfforts,
    allowNoEffort = true,
    effortOverride = null,
    objective = 'default',
    classification = null,
    codingTiers = DEFAULT_CODING_TIERS,
    eligibilityStore = proxyEligibilityStore,
    eligibilityScope,
    eligibilityRequest: suppliedEligibilityRequest,
    runtimeCatalog,
    allowEmptySupportedEfforts = false,
    allowUnknownNoEffort = false,
    requiresTools = false,
  } = options;

  if (catalogue?.discovery === 'complete' && Array.isArray(catalogue.models) && catalogue.models.length === 0) {
    return EMPTY_CANDIDATES;
  }

  const eligibilityRequest = suppliedEligibilityRequest || {
    awfEligibility: eligibilityStore.pin(),
    awfEligibilityScope: eligibilityScope,
  };
  pinRequestEligibility(eligibilityRequest);

  let pool;
  try {
    pool = buildRoutingCandidates({
      catalogue,
      policy,
      candidateModels,
      endpoints,
      supportedEfforts,
      allowNoEffort,
      effortOverride,
      allowEmptySupportedEfforts,
      allowUnknownNoEffort,
      requiresTools,
      eligibilityRequest,
    });
  } catch (error) {
    if (error instanceof RoutingError &&
        (error.code === 'model_policy_violation' || error.code === 'no_route')) {
      return EMPTY_CANDIDATES;
    }
    throw error;
  }

  return rankTierFallbackPool(pool, {
    objective,
    classification,
    codingTiers,
    policy,
    eligibilityRequest,
    ...(Object.hasOwn(options, 'pricingCatalogue') ? { pricingCatalogue: options.pricingCatalogue } : {}),
    runtimeCatalog,
    applyPreflight: true,
  });
}

function runRoutingValidator(fn) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof RoutingError) {
      throw new SelectModelValidationError(error.message);
    }
    throw error;
  }
}

/**
 * Strictly validate a closed-schema POST /select-model request body.
 *
 * @param {unknown} raw
 * @returns {object} Normalized frozen request parameters
 */
function validateSelectModelRequest(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new SelectModelValidationError('Request body must be a JSON object');
  }

  for (const key of Object.keys(raw)) {
    if (!SELECT_MODEL_ALLOWED_KEYS.has(key)) {
      throw new SelectModelValidationError(`Unknown field: ${key}`);
    }
  }

  if (!Object.hasOwn(raw, 'provider')) {
    throw new SelectModelValidationError('provider is required');
  }
  const provider = raw.provider;
  if (
    typeof provider !== 'string' ||
    provider.length === 0 ||
    provider.length > MAX_PROVIDER_LENGTH ||
    provider.trim() !== provider ||
    CONTROL_CHAR_RE.test(provider)
  ) {
    throw new SelectModelValidationError('provider must be a non-empty string without leading/trailing whitespace');
  }

  if (!Object.hasOwn(raw, 'supported_efforts')) {
    throw new SelectModelValidationError('supported_efforts is required');
  }
  const supportedEfforts = runRoutingValidator(() =>
    normalizeRoutingSupportedEfforts(raw.supported_efforts, 'supported_efforts', { allowEmpty: true }),
  );

  // Default omitted or null endpoints to all supported protocols so omitting an
  // optional filter never drops valid omitted-effort choices on Responses-only models.
  const endpoints = raw.endpoints === undefined || raw.endpoints === null
    ? VALID_ENDPOINTS
    : runRoutingValidator(() => normalizeRoutingEndpoints(raw.endpoints, 'endpoints'));

  let candidateModels = null;
  if (raw.candidate_models !== undefined && raw.candidate_models !== null) {
    if (!Array.isArray(raw.candidate_models) || raw.candidate_models.length === 0) {
      throw new SelectModelValidationError('candidate_models must be a non-empty array or null');
    }
    if (raw.candidate_models.length > MAX_CANDIDATE_MODEL_PATTERNS) {
      throw new SelectModelValidationError(
        `candidate_models must contain at most ${MAX_CANDIDATE_MODEL_PATTERNS} patterns`,
      );
    }
    candidateModels = Object.freeze(raw.candidate_models.map((pattern, index) => {
      if (typeof pattern !== 'string' || !pattern.trim()) {
        throw new SelectModelValidationError(`candidate_models[${index}] must be a nonblank string`);
      }
      const trimmed = pattern.trim();
      if (trimmed.length > MAX_CANDIDATE_MODEL_PATTERN_LENGTH) {
        throw new SelectModelValidationError(
          `candidate_models[${index}] must be at most ${MAX_CANDIDATE_MODEL_PATTERN_LENGTH} characters`,
        );
      }
      if (trimmed.includes('${{') || CONTROL_CHAR_RE.test(trimmed)) {
        throw new SelectModelValidationError(`candidate_models[${index}] must be a literal model pattern`);
      }
      return trimmed;
    }));
  }

  const allowNoEffort = runRoutingValidator(() =>
    normalizeRoutingAllowNoEffort(raw.allow_no_effort, 'allow_no_effort'),
  );
  const effortOverride = runRoutingValidator(() =>
    normalizeRoutingEffortOverride(raw.effort_override, 'effort_override'),
  );

  let objective = 'default';
  if (raw.objective !== undefined && raw.objective !== null) {
    if (typeof raw.objective !== 'string' || !VALID_OBJECTIVE_SET.has(raw.objective)) {
      throw new SelectModelValidationError(
        `objective must be one of: ${SELECTOR_OBJECTIVES.join(', ')}`,
      );
    }
    objective = raw.objective;
  }

  return Object.freeze({
    provider,
    endpoints,
    candidateModels,
    supportedEfforts,
    allowNoEffort,
    effortOverride,
    objective,
  });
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
  // Native OpenAI/Anthropic OIDC adapters are configured before their first token
  // resolves (isEnabled() is temporarily false until OIDC initialization completes).
  const isConfigured = typeof adapter.isEnabled === 'function' &&
    (adapter.isEnabled() === true || Boolean(adapter.getOidcProvider?.()));
  if (!isConfigured || typeof adapter.getTargetHost !== 'function') return false;
  const targetHost = adapter.getTargetHost();
  const targetScheme = adapter.getTargetScheme?.();
  return typeof targetHost === 'string' &&
    targetHost.toLowerCase() === NATIVE_PROVIDER_HOSTS[provider] &&
    (targetScheme === undefined || targetScheme === 'https');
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

function requestRequiresTools(parsed) {
  if (!parsed || typeof parsed !== 'object') return false;
  if ((Array.isArray(parsed.tools) && parsed.tools.length > 0) ||
      (Array.isArray(parsed.functions) && parsed.functions.length > 0)) return true;
  if ((parsed.tool_choice && parsed.tool_choice !== 'none') ||
      (parsed.function_call && parsed.function_call !== 'none')) return true;
  if (Array.isArray(parsed.messages) && parsed.messages.some(msg =>
    msg && (
      msg.role === 'tool' ||
      msg.role === 'function' ||
      msg.tool_call_id != null ||
      msg.function_call != null ||
      (Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0)
    ),
  )) return true;
  if (Array.isArray(parsed.input) && parsed.input.some(item =>
    item && ['function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output'].includes(item.type),
  )) return true;
  return false;
}

/**
 * Shared proxy-auto ranking helper used by both scoped-auto and Copilot
 * Responses auto (and `/reflect` scoped-auto candidate projection).
 *
 * @param {object} params
 * @returns {ReadonlyArray<object>}
 */
function selectProxyAutoCandidates({
  provider,
  canonicalEndpoint,
  models,
  records,
  policy = null,
  effortOverride = null,
  requiresTools = false,
  options = {},
}) {
  if (effortOverride !== null && !ROUTING_SUPPORTED_EFFORTS.includes(effortOverride)) {
    return EMPTY_CANDIDATES;
  }
  const discoveredModels = [...new Set(
    (models || []).filter(model => typeof model === 'string' && model.length > 0),
  )];
  if (discoveredModels.length === 0) return EMPTY_CANDIDATES;

  const catalogue = buildNormalizedCatalogueSnapshot({
    provider,
    discoveredModels,
    runtimeModels: Array.isArray(records) ? records : [],
    scope: options.scope,
  });

  return selectTierFallbackCandidates({
    catalogue,
    policy: policy || {},
    endpoints: [canonicalEndpoint],
    allowNoEffort: true,
    allowUnknownNoEffort: true,
    effortOverride,
    requiresTools,
    objective: 'default',
    eligibilityRequest: options.eligibilityRequest,
    eligibilityScope: options.scope,
    runtimeCatalog: options.runtimeCatalog,
    ...(options.codingTiers !== undefined ? { codingTiers: options.codingTiers } : {}),
  });
}

/**
 * Shared proxy-auto rewrite helper: reconciles query/body effort, ranks
 * candidates via `selectProxyAutoCandidates`, builds `(model, effort)` retry
 * tuples, and writes the selected model (and effort when no query/body effort
 * was provided) into a shallow-cloned request body.
 *
 * @param {object} params
 * @returns {{ body: Buffer, originalModel: string, resolvedModel: string, candidates: string[], candidateEntries: ReadonlyArray<object>, log: string[] } | null}
 */
function rewriteProxyAutoBody({
  parsed,
  originalModel,
  parameterSuffix,
  provider,
  endpoint,
  canonicalEndpoint,
  models,
  records,
  policy,
  options = {},
  logPrefix,
  stripFields = [],
}) {
  const queryEffort = extractQueryEffort(parameterSuffix);
  const bodyEffort = extractBodyEffort(parsed, endpoint);
  if (queryEffort !== null && bodyEffort !== null && queryEffort !== bodyEffort) {
    const error = new Error(
      `Conflicting reasoning effort values between model parameter ("${queryEffort}") and request body ("${bodyEffort}")`,
    );
    error.statusCode = 400;
    error.code = 'invalid_reasoning_effort';
    error.type = 'invalid_request_error';
    throw error;
  }
  const effortOverride = queryEffort !== null ? queryEffort : bodyEffort;
  if (effortOverride !== null && !ROUTING_SUPPORTED_EFFORTS.includes(effortOverride)) {
    const error = new Error(
      `Unsupported reasoning effort "${effortOverride}"; expected one of: ${ROUTING_SUPPORTED_EFFORTS.join(', ')}`,
    );
    error.statusCode = 400;
    error.code = 'invalid_reasoning_effort';
    error.type = 'invalid_request_error';
    throw error;
  }

  const ranked = selectProxyAutoCandidates({
    provider,
    canonicalEndpoint,
    models,
    records,
    policy,
    effortOverride,
    requiresTools: requestRequiresTools(parsed),
    options,
  });
  if (ranked.length === 0) return null;

  const candidates = ranked.map(entry => appendModelParameters(entry.wireModel, parameterSuffix));
  const candidateEntries = Object.freeze(ranked.map((entry, index) => Object.freeze({
    model: candidates[index],
    wireModel: entry.wireModel,
    effort: entry.effort,
  })));
  const resolvedModel = candidates[0];
  const nextBody = { ...parsed, model: resolvedModel };
  for (const field of stripFields) delete nextBody[field];
  if (queryEffort === null && bodyEffort === null && ranked[0].effort !== null) {
    applyBodyEffort(nextBody, endpoint, ranked[0].effort);
  }
  return {
    body: Buffer.from(JSON.stringify(nextBody), 'utf8'),
    originalModel,
    resolvedModel,
    candidates,
    candidateEntries,
    log: [`${logPrefix}: "${originalModel}" → "${resolvedModel}"`],
  };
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
