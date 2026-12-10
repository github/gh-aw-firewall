'use strict';

const { getCatalogueLoader } = require('./catalogue-loader');
const { ADMISSION_MODES, evaluateModelAdmission } = require('./model-admission');
const { pinRequestEligibility, proxyEligibilityStore } = require('./model-eligibility');
const { buildRoutingCandidates } = require('./routing-candidates');
const { PROTOCOL_TO_CANONICAL_ENDPOINT } = require('./routing-catalogue');
const { RoutingError } = require('./routing-errors');
const { DEFAULT_CODING_TIERS, orderFallbackChoices } = require('./routing-fallback-order');

const EMPTY_CANDIDATES = Object.freeze([]);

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

  const pricingOptions = {
    ...(pricingCatalogue !== undefined ? { catalogue: pricingCatalogue } : {}),
    ...(runtimeCatalog !== undefined ? { runtimeCatalog } : {}),
  };

  return evaluateModelAdmission(wireModel, provider, {
    mode: ADMISSION_MODES.STATIC,
    policy,
    eligibilityRequest,
    pricingOptions,
    requireVerifiedPricingUnderBudget: true,
  }).admitted;
}

function resolveEffectiveFallbackObjective(objective, classification) {
  const recommendedMode = classification?.mode && classification.mode !== 'unknown'
    ? classification.mode
    : null;
  if (typeof objective === 'string') {
    return objective === 'auto' && recommendedMode ? recommendedMode : objective;
  }
  if (!objective || typeof objective !== 'object') return 'default';
  const effectiveMode = objective.mode === 'auto' && recommendedMode
    ? recommendedMode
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

function buildSelectorCandidatePool(options) {
  const {
    catalogue,
    policy = {},
    candidateModels = null,
    endpoints,
    supportedEfforts,
    allowNoEffort = true,
    effortOverride = null,
    eligibilityStore = proxyEligibilityStore,
    eligibilityScope,
    eligibilityRequest: suppliedEligibilityRequest,
    allowEmptySupportedEfforts = false,
    allowUnknownNoEffort = false,
    allowSelectorEndpoints = false,
    requiresTools = false,
  } = options;

  if (catalogue?.discovery === 'complete' && Array.isArray(catalogue.models) && catalogue.models.length === 0) {
    return null;
  }

  const eligibilityRequest = suppliedEligibilityRequest || {
    awfEligibility: eligibilityStore.pin(),
    awfEligibilityScope: eligibilityScope,
  };
  pinRequestEligibility(eligibilityRequest);

  try {
    const pool = buildRoutingCandidates({
      catalogue,
      policy,
      candidateModels,
      endpoints,
      supportedEfforts,
      allowNoEffort,
      effortOverride,
      allowEmptySupportedEfforts,
      allowUnknownNoEffort,
      allowSelectorEndpoints,
      requiresTools,
      eligibilityRequest,
    });
    return { pool, eligibilityRequest };
  } catch (error) {
    if (error instanceof RoutingError &&
        (error.code === 'model_policy_violation' || error.code === 'no_route')) {
      return null;
    }
    throw error;
  }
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
    policy = {},
    objective = 'default',
    classification = null,
    codingTiers = DEFAULT_CODING_TIERS,
    runtimeCatalog,
  } = options;

  const built = buildSelectorCandidatePool(options);
  if (!built) return EMPTY_CANDIDATES;

  return rankTierFallbackPool(built.pool, {
    objective,
    classification,
    codingTiers,
    policy,
    eligibilityRequest: built.eligibilityRequest,
    ...(Object.hasOwn(options, 'pricingCatalogue') ? { pricingCatalogue: options.pricingCatalogue } : {}),
    runtimeCatalog,
    applyPreflight: true,
  });
}

module.exports = {
  EMPTY_CANDIDATES,
  buildSelectorCandidatePool,
  passesStaticModelPreflight,
  rankTierFallbackPool,
  resolveEffectiveFallbackObjective,
  selectTierFallbackCandidates,
};
