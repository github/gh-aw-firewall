'use strict';

const { logRequest } = require('../../logging');
const { getRuntimePricingFact, getRuntimePricingCaptureTime } = require('../../runtime-model-catalog');
const { getCatalogueLoader } = require('../../catalogue-loader');
const { getCentralPricingFact, getMaintainedPricingFact, getImportedPricingFact,
  getMedianPricingFact } = require('../../catalogue-pricing');
const { resolveApiKey, deriveCopilotApiTarget, isGithubCopilotCatalogTarget } = require('../../providers/copilot-auth');
const { getProviderPricingFact } = require('../../provider-pricing-overlays');
const { getConfiguredPricingFact } = require('../../model-pricing-catalog');
const { PROVIDER_COPILOT } = require('../../provider-names');
const { resolvePricing, selectPricingFact } = require('../../catalogue-contract/pricing-resolution');
const { resolveModelIdentity } = require('../../model-identity');
const { getDecisionProtocol, SYSTEM_ONE_PATH } = require('../../proxy-utils');
const {
  SYSTEM_ONE_PRICING, BUILTIN_FALLBACK_PRICING,
  DYNAMIC_SELECTOR_FALLBACK_PRICING, DYNAMIC_SELECTOR_FALLBACK_PRICING_SOURCE,
  getDynamicSelectorDescriptor, isRecognizedDynamicSelector,
} = require('./pricing-fallbacks');
const {
  canonicalizeModel, buildPricingResolutionError, getPricingEndpoint, needsNativeDecisionsTariff,
} = require('./pricing-model-identity');
const { createPricingWarnings } = require('./pricing-warnings');

function createAiCreditsPricing({ getState, getAiCreditsConfig }) {
  const { warnUnsupportedEndpointPricing, warnSelectedModelPricing, warnMissingModelPricing } =
    createPricingWarnings({ getState });

  function resolveModelPricing(model, state = getState(), provider = undefined, inputTokens = 0, options = {}) {
    if (provider === PROVIDER_COPILOT && options.githubCopilotBackend === true &&
        options.purpose === 'routing_classification' && options.upstreamPath === SYSTEM_ONE_PATH &&
        model === 'microsoft-decision-1-1') {
      return SYSTEM_ONE_PRICING;
    }
    // Automatic native Decisions must not inherit the generative Luna tariff.
    if (needsNativeDecisionsTariff(provider, options)) {
      if (!options.quiet) warnUnsupportedEndpointPricing(provider, options.endpoint, state);
      return null;
    }
    const pricingModel = model.includes('?') ? model.slice(0, model.indexOf('?')) : model;
    let catalogue;
    const scope = provider
      ? { provider, channel: provider === PROVIDER_COPILOT ? 'copilot-api' : 'native-api' } : null;
    const capture = { identity: null, scope, inputTokens, time: null, maxAge: null, sources: {
      operator: () => provider ? getProviderPricingFact(provider, pricingModel, { verifiedOnly: options.verifiedOnly }) : null,
      configured: () => provider ? getConfiguredPricingFact(provider, pricingModel) : null,
      runtime: () => {
        capture.runtimeFact = provider
          ? getRuntimePricingFact(provider, pricingModel, options.runtimeCatalog, { now: options.now }) : null;
        catalogue = Object.hasOwn(options, 'catalogue') ? options.catalogue : getCatalogueLoader().capture();
        capture.time = catalogue?.time ?? null;
        capture.maxAge = catalogue?.maxAge ?? null;
        return capture.runtimeFact;
      },
      central: () => provider && !resolveApiKey(process.env) &&
        isGithubCopilotCatalogTarget(deriveCopilotApiTarget(process.env))
        ? getCentralPricingFact(provider, pricingModel, catalogue, { nativeInput: true }) : null,
      curated: () => getMaintainedPricingFact(provider, pricingModel, {
        scope, inputTokens, preferredTier: capture.runtimeFact?.tier,
        time: catalogue?.time ?? (options.runtimeCatalog
          ? getRuntimePricingCaptureTime(options.runtimeCatalog, provider) : undefined),
      }),
      imported: () => getImportedPricingFact(provider, pricingModel),
      selector: () => {
        const selector = getDynamicSelectorDescriptor(pricingModel, provider);
        return selector ? {
          source: DYNAMIC_SELECTOR_FALLBACK_PRICING_SOURCE, tier: 'conservative',
          default: DYNAMIC_SELECTOR_FALLBACK_PRICING,
          metadata: { accountingPolicy: 'dynamic_selector_fallback',
            dynamicSelector: selector.name, usedFallbackPricing: true },
        } : null;
      },
      configuredDefault: () => {
        if (options.verifiedOnly) return null;
        const { defaultPricing } = getAiCreditsConfig();
        return defaultPricing ? { source: 'configured_default', default: defaultPricing } : null;
      },
      median: () => options.allowMedianEstimate === false ? null : getMedianPricingFact(provider, pricingModel, inputTokens, {
        scope, catalogue, runtimeCatalog: options.runtimeCatalog,
        centralAllowed: !resolveApiKey(process.env) &&
          isGithubCopilotCatalogTarget(deriveCopilotApiTarget(process.env)),
      }),
      sentinel: () => pricingModel === 'unknown'
        ? { source: 'builtin_fallback', default: BUILTIN_FALLBACK_PRICING } : null,
    } };
    let resolution;
    try {
      capture.identity = provider
        ? resolveModelIdentity(pricingModel, provider, { scope, policy: { providerPrefix: false } }).identity : null;
      capture.endpoint = getPricingEndpoint(pricingModel, provider, options, capture.identity);
      capture.githubCopilotBackend = options.githubCopilotBackend ??
        isGithubCopilotCatalogTarget(deriveCopilotApiTarget(process.env));
      resolution = resolvePricing(capture);
      // A live tariff may lack cache rates. Only use it on its own when the
      // resolver exhausted model-specific sources, never ahead of a complete price.
      if (options.verifiedOnly && !resolution.result && resolution.missingModelPricing && capture.runtimeFact) {
        const live = selectPricingFact(capture.runtimeFact, inputTokens);
        const componentSources = Object.fromEntries(Object.keys(live.pricing)
          .map(field => [field, { source: live.source }]));
        return { ...live, componentSources };
      }
    } catch {
      if (!options.quiet) state.pricingFailure = true;
      logRequest('error', 'pricing_resolution_error', {
        reason: 'shared_resolver_failed', message: 'AI-credit pricing resolution failed; no price was applied.',
      });
      const error = new Error('AI-credit pricing resolution failed');
      error.code = 'pricing_resolution_error';
      error.statusCode = 500;
      throw error;
    }
    if (resolution.missingModelPricing && !options.quiet) {
      if (provider === PROVIDER_COPILOT && getDecisionProtocol(capture.endpoint) && capture.githubCopilotBackend) {
        warnUnsupportedEndpointPricing(provider, capture.endpoint, state);
      } else {
        warnSelectedModelPricing(model, provider, resolution.result, state);
      }
    }
    return resolution.result ? { ...resolution.result, componentSources: resolution.componentSources } : null;
  }

  /**
   * Side-effect-free check for whether a model has resolvable AI-credits pricing.
   *
   * Both the default and the highest selectable pricing tier must resolve.
   * Does not warn for missing prices or mutate guard state. Operational failures
   * are logged and thrown, not treated as missing pricing.
   *
   * @param {string} model
   * @param {string} [provider]
   * @returns {boolean}
   */
  function isModelPriceable(model, provider = undefined, options = {}) {
    if (!model) return true;
    const defaultTier = resolveModelPricing(model, getState(), provider, 0, { ...options, quiet: true });
    if (!defaultTier) return false;
    const highestTier = resolveModelPricing(
      model,
      getState(),
      provider,
      Number.MAX_SAFE_INTEGER,
      { ...options, quiet: true },
    );
    return !!highestTier;
  }

  function checkModelPricing(model, provider = undefined, options = {}) {
    if (getState().pricingFailure) return buildPricingResolutionError();
    const cache = model && options.pricingCache instanceof Map ? options.pricingCache : null;
    const cacheKey = cache ? `${provider || ''}\u0000${model}\u0000${options.endpoint || ''}\u0000${options.githubCopilotBackend ?? ''}\u0000${options.purpose || ''}` : null;
    if (cache && cache.has(cacheKey)) return cache.get(cacheKey);
    try {
      getAiCreditsConfig();
      if (model) {
        const selected = resolveModelPricing(model, getState(), provider, 0, { ...options, quiet: true });
        if (selected?.estimate) warnSelectedModelPricing(model, provider, selected);
        else if (!selected || !isModelPriceable(model, provider, options)) {
          const endpoint = getPricingEndpoint(model, provider, options);
          if (needsNativeDecisionsTariff(provider, options) ||
              (provider === PROVIDER_COPILOT && getDecisionProtocol(endpoint) &&
                (options.githubCopilotBackend ?? isGithubCopilotCatalogTarget(deriveCopilotApiTarget(process.env))))) {
            warnUnsupportedEndpointPricing(provider, endpoint);
          } else {
            warnMissingModelPricing(model);
          }
        }
      }
    } catch (error) {
      if (error.code !== 'pricing_resolution_error') throw error;
      const failure = buildPricingResolutionError();
      if (cache) cache.set(cacheKey, failure);
      return failure;
    }
    if (cache) cache.set(cacheKey, null);
    return null;
  }

  return {
    resolveModelPricing,
    checkModelPricing,
    isModelPriceable,
    isRecognizedDynamicSelector,
    canonicalizeModel,
    getDynamicSelectorDescriptor,
  };
}

module.exports = { createAiCreditsPricing };
