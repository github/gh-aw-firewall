'use strict';

const exact = require('./catalogue-contract/exact-pricing');
const { resolveModelPricing } = require('./guards/ai-credits-guard');
const { getMaxRunsBlockState } = require('./guards/max-runs-guard');
const { normalizePolicyList } = require('./routing-candidates');
const { createRoutingCatalogue } = require('./routing-catalogue');
const { parseRoutingConfig } = require('./routing-config');
const { createRoutingController } = require('./routing-controller');
const { createRoutingError } = require('./routing-errors');
const { writeRoutingRecord } = require('./routing-persistence');
const { createRoutingProviderExecutor } = require('./routing-provider-executor');
const { createRoutingRouterClient } = require('./routing-router-client');
const { loadAdaptiveInput, loadRoutingConversation, loadRoutingSubagents } = require('./routing-runtime-io');
const { createSubagentClassifier } = require('./routing-subagents');
const { cachedModels, keyValidationResults } = require('./key-validation');
const { logRequest } = require('./logging');
const { checkRateLimit, proxyRequest } = require('./proxy-request');
const { getRuntimeModels } = require('./runtime-model-catalog');

// Tracing is optional, as in proxy-request.js.
let defaultRouterTracing = null;
try {
  ({ routerCallTracing: defaultRouterTracing = null } = require('./otel'));
} catch (err) {
  if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
}

// Never estimate a pair's cost from a price that is not the model's own tariff.
const NOT_A_TARIFF = new Set(['dynamic_selector_fallback', 'configured_default', 'median_estimate', 'builtin_fallback']);

/**
 * Credits for a run's average tokens at a model's own base tariff, with the meter's semantics:
 * input excludes cache reads and writes, and reasoning is part of output, charged at the
 * reasoning rate when the tariff has one. When a verified tariff explicitly has no separate
 * cache-write charge (`cacheWrite === null`, not `unavailable`), `cache_write` tokens are
 * repriced at the challenger's verified `input` rate because providers without a cache-write
 * surcharge bill uncached prompt tokens at the input rate. Long-context tiers and promotions
 * apply per request, so a per-run estimate uses the default tier at list price. Fallback or
 * unavailable component prices give no estimate when the run used those tokens.
 */
function createAdaptivePrice(resolve = resolveModelPricing) {
  return (mapping, tokens, pricingOptions) => {
    let resolution;
    try {
      resolution = resolve(mapping.wireModel, undefined, mapping.provider, 0, {
        ...(pricingOptions && Object.hasOwn(pricingOptions, 'catalogue') ? { catalogue: pricingOptions.catalogue } : {}),
        quiet: true,
        allowMedianEstimate: false,
      });
    } catch {
      return null;
    }
    if (!resolution || resolution.estimate || resolution.usedFallbackPricing === true ||
        NOT_A_TARIFF.has(resolution.source)) return null;
    const { pricing } = resolution;
    // A partial tariff keeps its own source but can fill components from fallbacks.
    const ownTariff = field => !NOT_A_TARIFF.has(resolution.componentSources?.[field]?.source);
    const componentUnavailable = field => resolution.componentSources?.[field]?.unavailable === true;
    // Only reprice cache_write at input when cacheWrite === null came from the same tariff as input.
    const sameTariffAsInput = field => !resolution.componentSources ||
      (resolution.componentSources[field]?.source !== undefined &&
       resolution.componentSources[field]?.source === resolution.componentSources.input?.source &&
       resolution.componentSources[field]?.tier === resolution.componentSources.input?.tier);
    const perToken = field => {
      if (pricing[field] === undefined || pricing[field] === null) return null;
      const value = exact.rate(pricing, field);
      return Number(value.n) / Number(value.d) / 10_000; // $ per million tokens at $0.01 per credit
    };
    const input = perToken('input');
    const output = perToken('output');
    if (input === null || output === null || !ownTariff('input') || !ownTariff('output')) return null;
    const reasoningRate = pricing.reasoning === undefined ? output : (perToken('reasoning') ?? 0);
    const reasoning = tokens.reasoning === null ? 0 : Math.min(tokens.reasoning, tokens.output);
    if ((tokens.cache_read > 0 && (!ownTariff('cachedInput') || componentUnavailable('cachedInput'))) ||
        (tokens.cache_write > 0 && (!ownTariff('cacheWrite') || componentUnavailable('cacheWrite') ||
          pricing.cacheWrite === undefined ||
          (pricing.cacheWrite === null && !sameTariffAsInput('cacheWrite')))) ||
        (reasoning > 0 && pricing.reasoning !== undefined &&
          (!ownTariff('reasoning') || componentUnavailable('reasoning')))) return null;
    // Verified tariffs without a separate cache-write charge bill uncached prompt tokens at input.
    const cacheWriteRate = perToken('cacheWrite') ?? (pricing.cacheWrite === null ? input : 0);
    return tokens.input * input + tokens.cache_read * (perToken('cachedInput') ?? 0) +
      tokens.cache_write * cacheWriteRate + (tokens.output - reasoning) * output +
      reasoning * reasoningRate;
  };
}

/**
 * Route routing stage records into the proxy log at the matching severity.
 *
 * @param {(level: string, event: string, record: object) => void} [writeLog]
 * @returns {{ record: (record: object) => void }}
 */
function createRoutingObserver(writeLog = logRequest) {
  return Object.freeze({
    record(record) {
      const level = record.stage === 'failure' ? 'warn' : 'info';
      try {
        writeLog(level, 'model_routing', record);
      } catch {
        // Console logging must not prevent persistence or affect routing.
      }
      writeRoutingRecord(record);
    },
  });
}

/**
 * Parse an allow/deny model policy supplied as a raw JSON environment value.
 *
 * @param {string|undefined} raw
 * @param {string} name Environment variable name, used in the error message.
 * @returns {string[]|null}
 */
function parsePolicyList(raw, name) {
  let value;
  try {
    value = raw === undefined ? null : JSON.parse(raw);
  } catch {
    throw createRoutingError('routing_configuration_error', `${name} must contain valid JSON`);
  }
  return normalizePolicyList(value, name);
}

function createRoutingRuntimeDeps({
  getAdapter,
  getCopilotAdapter,
  routerTransport,
  routerTracing = defaultRouterTracing,
}) {
  const policy = {
    allowedModels: parsePolicyList(process.env.AWF_ALLOWED_MODELS, 'AWF_ALLOWED_MODELS'),
    disallowedModels: parsePolicyList(process.env.AWF_DISALLOWED_MODELS, 'AWF_DISALLOWED_MODELS'),
  };
  if (typeof getAdapter !== 'function' && typeof getCopilotAdapter !== 'function') {
    throw createRoutingError('routing_configuration_error', 'The provider adapter owner is unavailable');
  }
  const resolveAdapter = getAdapter || (provider => provider === 'copilot' ? getCopilotAdapter?.() : null);

  const catalogue = createRoutingCatalogue({
    getAdapter: resolveAdapter,
    getDiscoveredModels: provider => cachedModels[provider],
    getRuntimeModels,
    getKeyValidationResult: provider => keyValidationResults[provider],
  });
  const executor = createRoutingProviderExecutor({
    getAdapter: resolveAdapter,
    proxyRequest,
    checkRateLimit,
  });
  const planner = createRoutingRouterClient({ transport: routerTransport, tracing: routerTracing });
  return { policy, catalogue, executor, planner };
}

/**
 * Compose a routing controller from environment configuration.
 *
 * Returns null when main-agent routing is not configured. The controller is dormant: it
 * contacts no router until run() is called.
 *
 * @returns {{ run: Function }|null}
 */
function createProductionRoutingController({
  rawConfig = process.env.AWF_ROUTING_CONFIG,
  getAdapter,
  getCopilotAdapter,
  routerTransport,
  routerTracing = defaultRouterTracing,
  observer = createRoutingObserver(),
  clock,
  random,
  eligibilityStore,
  eligibilityScope,
} = {}) {
  const config = parseRoutingConfig(rawConfig);
  if (config === null || !config.task) return null;
  const { policy, catalogue, executor, planner } = createRoutingRuntimeDeps({
    getAdapter, getCopilotAdapter, routerTransport, routerTracing,
  });

  const adaptive = config.adaptiveSummaryFile ? loadAdaptiveInput(config.adaptiveSummaryFile) : undefined;
  return createRoutingController({
    config,
    planner,
    ...(adaptive ? { adaptive, priceRoute: createAdaptivePrice() } : {}),
    catalogue,
    policy,
    loadConversation: loadRoutingConversation,
    executor,
    observer,
    routerIdentity: Object.freeze({ name: 'gh-aw-router' }),
    ...(eligibilityStore ? { eligibilityStore } : {}),
    ...(eligibilityScope ? { eligibilityScope } : {}),
    ...(clock ? { clock } : {}),
    ...(random ? { random } : {}),
  });
}

function buildProductionSubagentClassifier({
  subagentsFile,
  initialSubagents,
  getAdapter,
  getCopilotAdapter,
  routerTransport,
  routerTracing = defaultRouterTracing,
  observer,
  getReservedRuns,
}) {
  const { policy, catalogue, executor, planner } = createRoutingRuntimeDeps({
    getAdapter, getCopilotAdapter, routerTransport, routerTracing,
  });
  return createSubagentClassifier({
    subagentsFile,
    ...(initialSubagents === undefined ? {} : { initialSubagents }),
    planner,
    catalogue,
    policy,
    loadSubagents: loadRoutingSubagents,
    executor,
    observer,
    routerIdentity: Object.freeze({ name: 'gh-aw-router' }),
    getMaxRunsState: getMaxRunsBlockState,
    getReservedRuns,
  });
}

module.exports = {
  buildProductionSubagentClassifier,
  createAdaptivePrice,
  createProductionRoutingController,
  createRoutingObserver,
  defaultRouterTracing,
};
