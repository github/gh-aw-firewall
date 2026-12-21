'use strict';

const { buildCommonGuardChecks } = require('./common-guard-checks');
const { getMaxRunsBlockState, buildMaxRunsExceededError } = require('./max-runs-guard');
const { getMaxCacheMissesBlockState, buildMaxCacheMissesExceededError } = require('./max-cache-misses-guard');
const { getPermissionDeniedBlockState, buildPermissionDeniedLimitError } = require('./max-permission-denied-guard');
const { getAiCreditsBlockState, buildAiCreditsLimitError, checkModelPricing } = require('./ai-credits-guard');
const { getModelMultiplierCapBlockState, buildModelMultiplierCapError } = require('./max-model-multiplier-guard');
const { getRetiredModelBlockState, buildRetiredModelError } = require('./retired-model-guard');
const { getModelPolicyBlockState, buildModelPolicyError } = require('./model-policy-guard');

function getCurrentGuardChecks(model, provider, pricingOptions) {
  return buildCommonGuardChecks({
    getMaxRunsBlockState,
    buildMaxRunsExceededError,
    getMaxCacheMissesBlockState,
    buildMaxCacheMissesExceededError,
    getPermissionDeniedBlockState,
    buildPermissionDeniedLimitError,
    getAiCreditsBlockState,
    buildAiCreditsLimitError,
    getModelMultiplierCapBlockState,
    buildModelMultiplierCapError,
    getRetiredModelBlockState,
    buildRetiredModelError,
    checkModelPricing: (candidate, route) => checkModelPricing(candidate, route, pricingOptions),
    getModelPolicyBlockState,
    buildModelPolicyError,
  }, model, provider);
}

module.exports = { getCurrentGuardChecks };
