'use strict';

const { checkModelPricing, isModelPriceable, resolveModelPricing } = require('./guards/ai-credits-guard');
const { parseAiCreditsConfig } = require('./guards/ai-credits/config');
const {
  getModelMultiplierCapBlockState,
  buildModelMultiplierCapError,
} = require('./guards/max-model-multiplier-guard');
const {
  getModelPolicyBlockState,
  isModelPermittedByPolicy,
  buildModelPolicyError,
} = require('./guards/model-policy-guard');
const {
  getRetiredModelBlockState,
  buildRetiredModelError,
} = require('./guards/retired-model-guard');
const { evaluateModelEligibility, buildEligibilityError } = require('./model-eligibility');
const { getCurrentGuardChecks } = require('./proxy-guards');

const ADMISSION_MODES = Object.freeze({
  STATIC: 'static',
  LIVE: 'live',
});

const VALID_ADMISSION_MODES = new Set(Object.values(ADMISSION_MODES));

const NON_VERIFIED_PRICING_SOURCES = new Set([
  'dynamic_selector_fallback',
  'configured_default',
  'median_estimate',
  'builtin_fallback',
]);

const ADMITTED_RESULT = Object.freeze({
  admitted: true,
  code: null,
  message: null,
});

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
  return hasAcceptedBudgetPricing(wireModel, provider, pricingOptions, isVerifiedTariffResolution);
}

function hasAcceptedBudgetPricing(wireModel, provider, pricingOptions, accepts) {
  if (!wireModel) return true;
  const opts = { ...pricingOptions, quiet: true, allowMedianEstimate: false };
  try {
    const defaultTier = resolveModelPricing(wireModel, undefined, provider, 0, opts);
    if (!accepts(defaultTier)) return false;
    const highestTier = resolveModelPricing(wireModel, undefined, provider, Number.MAX_SAFE_INTEGER, opts);
    return accepts(highestTier);
  } catch (error) {
    if (error?.code !== 'pricing_resolution_error') throw error;
    return false;
  }
}

function checkLiveGuards(wireModel, provider, ctx) {
  if (typeof ctx.isPermitted === 'function') {
    return ctx.isPermitted(wireModel, provider)
      ? null
      : { code: 'guard_rejected', message: `Model '${wireModel}' was rejected by live proxy guards` };
  }
  const getGuards = ctx.getGuardChecks || getCurrentGuardChecks;
  for (const guard of getGuards(wireModel, provider, ctx.pricingOptions)) {
    if (!guard.isBlocked(guard.block)) continue;
    const envelope = guard.buildError(guard.block);
    const error = envelope?.error || envelope;
    const code = error?.type || error?.code || guard.eventName;
    return { code, message: error?.message || `Model routing is blocked by ${code}` };
  }
  return null;
}

function checkRetiredModel(wireModel, provider) {
  const block = getRetiredModelBlockState(wireModel, provider, { inputMode: 'native' });
  return block ? { code: 'retired_model', message: buildRetiredModelError(block).error.message } : null;
}

function checkModelPolicy(wireModel, provider, ctx) {
  const { policy } = ctx;
  if (policy && (policy.allowedModels?.length || policy.disallowedModels?.length)) {
    return isModelPermittedByPolicy(
      wireModel,
      policy.allowedModels ?? null,
      policy.disallowedModels ?? null,
      provider,
    )
      ? null
      : { code: 'model_policy_violation', message: `Model '${wireModel}' is not permitted by the model policy.` };
  }
  const block = getModelPolicyBlockState(wireModel, provider);
  return block ? { code: 'model_policy_violation', message: buildModelPolicyError(block).error.message } : null;
}

function checkModelMultiplierCap(wireModel, provider, ctx) {
  // In live mode, the guard source (getGuardChecks / isPermitted) owns the cap check
  // so caller-supplied guard overrides retain control.
  if (ctx.mode === ADMISSION_MODES.LIVE) return null;
  const block = getModelMultiplierCapBlockState(wireModel, provider);
  if (!block) return null;
  const error = buildModelMultiplierCapError(block).error;
  return { code: error.type, message: error.message };
}

function hasBudgetPricing(wireModel, provider, pricingOptions, allowConfiguredDefault) {
  if (!allowConfiguredDefault) {
    return hasAcceptedBudgetPricing(wireModel, provider, pricingOptions, resolution =>
      isVerifiedTariffResolution(resolution) ||
      (pricingOptions.purpose === 'routing_classification' && resolution?.source === 'endpoint_reference_estimate'));
  }
  try {
    return isModelPriceable(wireModel, provider, { ...pricingOptions, allowMedianEstimate: false });
  } catch (error) {
    if (error?.code !== 'pricing_resolution_error') throw error;
    return false;
  }
}

function checkVerifiedPricing(wireModel, provider, ctx) {
  const pricingOptions = ctx.pricingOptions || {};
  if (ctx.mode === ADMISSION_MODES.STATIC) {
    const { valid, config } = readAiCreditsConfigReadOnly();
    if (!valid || checkModelPricing(null)) {
      return { code: 'pricing_resolution_error', message: 'AI-credit pricing resolution failed' };
    }
    if (config.exactMax !== null) {
      return ctx.requireVerifiedPricingUnderBudget && !hasBudgetPricing(wireModel, provider, pricingOptions, ctx.allowConfiguredDefaultPricing)
        ? { code: 'pricing_resolution_error', message: 'Fallback model has no verified pricing under an AI-credit budget' }
        : null;
    }
    try {
      resolveModelPricing(wireModel, undefined, provider, 0, {
        ...pricingOptions,
        quiet: true,
        allowMedianEstimate: false,
      });
    } catch (error) {
      if (error?.code !== 'pricing_resolution_error') throw error;
      return { code: 'pricing_resolution_error', message: 'AI-credit pricing resolution failed' };
    }
    return null;
  }

  if (
    ctx.requireVerifiedPricingUnderBudget &&
    hasActiveAiCreditsBudget() &&
    !hasBudgetPricing(wireModel, provider, pricingOptions, ctx.allowConfiguredDefaultPricing)
  ) {
    return {
      code: 'pricing_resolution_error',
      message: 'Fallback model has no verified pricing under an AI-credit budget',
    };
  }
  return null;
}

function checkModelEligibility(wireModel, provider, ctx) {
  const decision = evaluateModelEligibility(
    wireModel,
    provider,
    ctx.eligibilityRequest || {},
    { inputMode: 'native' },
  );
  return decision.admitted ? null : { code: 'no_route', message: buildEligibilityError(decision).error.message };
}

/**
 * Single ordered list of per-model admission predicates shared across static
 * selection preflight, router primary/fallback guard checks, and automatic
 * recovery.
 */
const PER_MODEL_ADMISSION_CHECKS = Object.freeze([
  checkRetiredModel,
  checkModelPolicy,
  checkModelMultiplierCap,
  checkVerifiedPricing,
  checkModelEligibility,
]);

function reject(rejection) {
  return Object.freeze({
    admitted: false,
    code: rejection.code,
    message: rejection.message,
  });
}

/**
 * Evaluate the shared per-model admission rules in explicit `static`
 * (read-only) or `live` mode.
 *
 * In `live` mode, live guards run before per-model checks by default so
 * run-wide terminal blocks (such as exhausted AI credits or max runs) are not
 * masked by skippable per-model rejections. Pass `deferLiveGuards: true` when
 * scanning candidate pools (such as automatic recovery) so discarded
 * ineligible/unpriced candidates do not invoke live guard pricing scans.
 *
 * @param {string} wireModel
 * @param {string} provider
 * @param {object} options
 * @param {'static'|'live'} options.mode
 * @param {{ allowedModels?: string[]|null, disallowedModels?: string[]|null }|null} [options.policy]
 * @param {object} [options.eligibilityRequest]
 * @param {object} [options.pricingOptions]
 * @param {boolean} [options.requireVerifiedPricingUnderBudget=true]
 * @param {boolean} [options.allowConfiguredDefaultPricing=false]
 * @param {boolean} [options.deferLiveGuards=false]
 * @param {Function} [options.getGuardChecks]
 * @param {Function} [options.isPermitted]
 * @returns {{ admitted: boolean, code: string|null, message: string|null }}
 */
function evaluateModelAdmission(wireModel, provider, options = {}) {
  const {
    mode,
    policy = null,
    eligibilityRequest = {},
    pricingOptions,
    requireVerifiedPricingUnderBudget = true,
    allowConfiguredDefaultPricing = false,
    deferLiveGuards = false,
    getGuardChecks,
    isPermitted,
  } = options;

  if (!VALID_ADMISSION_MODES.has(mode)) {
    throw new Error(`Invalid model admission mode "${String(mode)}"; expected "static" or "live"`);
  }

  const ctx = {
    mode,
    policy,
    eligibilityRequest,
    pricingOptions,
    requireVerifiedPricingUnderBudget,
    allowConfiguredDefaultPricing,
    getGuardChecks,
    isPermitted,
  };

  if (mode === ADMISSION_MODES.LIVE && !deferLiveGuards) {
    const liveRejection = checkLiveGuards(wireModel, provider, ctx);
    if (liveRejection) return reject(liveRejection);
  }

  for (const check of PER_MODEL_ADMISSION_CHECKS) {
    const rejection = check(wireModel, provider, ctx);
    if (rejection) return reject(rejection);
  }

  if (mode === ADMISSION_MODES.LIVE && deferLiveGuards) {
    const liveRejection = checkLiveGuards(wireModel, provider, ctx);
    if (liveRejection) return reject(liveRejection);
  }

  return ADMITTED_RESULT;
}

module.exports = {
  ADMISSION_MODES,
  evaluateModelAdmission,
  hasActiveAiCreditsBudget,
  hasVerifiedFallbackPricing,
};
