'use strict';

const {
  parseModelAliases,
  filterResolvableAliases,
  filterAvailableModelsToConfiguredProviders,
} = require('./model-resolver');
const { createModelBodyTransformFactory } = require('./model-body-transform');
const { sanitizeForLog, logRequest } = require('./logging');
const {
  ALLOWED_MODELS,
  DISALLOWED_MODELS,
} = require('./guards/model-policy-guard');
const { getFallbackModels } = require('./model-fallback-chain');

const MODEL_ALIASES_RAW = (process.env.AWF_MODEL_ALIASES || '').trim() || undefined;
const MODEL_ALIASES = parseModelAliases(MODEL_ALIASES_RAW);
const DEFAULT_MODEL_FALLBACK = Object.freeze({ enabled: true, excludeEngines: Object.freeze([]) });

/**
 * The effective model policy config used during alias resolution.
 * Null means "no policy" (all models are permitted).
 */
const MODEL_POLICY_CONFIG = (ALLOWED_MODELS || DISALLOWED_MODELS)
  ? { allowedModels: ALLOWED_MODELS, disallowedModels: DISALLOWED_MODELS }
  : null;

function parseExcludeEngines(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(
    value
      .filter(engine => typeof engine === 'string')
      .map(engine => engine.trim().toLowerCase())
      .filter(Boolean),
  )];
}

function parseModelFallbackRaw(rawConfig) {
  const defaultConfig = { enabled: DEFAULT_MODEL_FALLBACK.enabled, excludeEngines: [] };
  if (!rawConfig) return { config: defaultConfig, deprecatedStrategy: null };
  try {
    const parsed = JSON.parse(rawConfig);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { config: defaultConfig, deprecatedStrategy: null };
    }
    const enabled = parsed.enabled === undefined ? true : Boolean(parsed.enabled);
    const excludeEngines = parseExcludeEngines(parsed.excludeEngines);
    let deprecatedStrategy = null;
    if (typeof parsed.strategy === 'string' && parsed.strategy.trim()) {
      deprecatedStrategy = parsed.strategy.trim();
    } else if (parsed.strategy !== undefined && parsed.strategy !== null) {
      deprecatedStrategy = String(parsed.strategy);
    }
    return { config: { enabled, excludeEngines }, deprecatedStrategy };
  } catch {
    return { config: defaultConfig, deprecatedStrategy: null };
  }
}

function parseModelFallbackConfig(rawConfig) {
  return parseModelFallbackRaw(rawConfig).config;
}

const MODEL_FALLBACK_RAW = (process.env.AWF_MODEL_FALLBACK || '').trim() || undefined;
const { config: MODEL_FALLBACK, deprecatedStrategy: DEPRECATED_MODEL_FALLBACK_STRATEGY } =
  parseModelFallbackRaw(MODEL_FALLBACK_RAW);

if (MODEL_ALIASES) {
  logRequest('info', 'startup', {
    message: 'Model aliases loaded',
    alias_count: Object.keys(MODEL_ALIASES.models).length,
    aliases: Object.keys(MODEL_ALIASES.models),
  });
} else if (MODEL_ALIASES_RAW) {
  logRequest('warn', 'startup', {
    message: 'AWF_MODEL_ALIASES is set but could not be parsed — model aliasing disabled',
  });
}

if (DEPRECATED_MODEL_FALLBACK_STRATEGY !== null) {
  logRequest('warn', 'model_fallback_strategy_deprecated', {
    strategy: sanitizeForLog(DEPRECATED_MODEL_FALLBACK_STRATEGY),
    message: 'apiProxy.modelFallback.strategy is deprecated and ignored; legacy middle_power fallback has been removed in favor of coding-tier runtime recovery controlled by apiProxy.modelFallback.enabled and excludeEngines.',
  });
}

logRequest('info', 'startup', {
  message: 'Model fallback policy loaded',
  model_fallback: MODEL_FALLBACK,
});

function getModelFallbackPolicyForProvider(provider) {
  if (!MODEL_FALLBACK.enabled) {
    return { effective: MODEL_FALLBACK, suppressed: false };
  }
  if (getFallbackModels().length > 0) {
    return {
      effective: { ...MODEL_FALLBACK, enabled: false },
      suppressed: true,
      suppression_reason: 'explicit_fallback_chain',
    };
  }
  if (MODEL_FALLBACK.excludeEngines && MODEL_FALLBACK.excludeEngines.includes(provider.toLowerCase())) {
    return {
      effective: { ...MODEL_FALLBACK, enabled: false },
      suppressed: true,
      suppression_reason: 'excluded_by_config',
    };
  }
  return { effective: MODEL_FALLBACK, suppressed: false };
}

function getEffectiveModelFallbackForReflect(adapters) {
  const effectiveByProvider = {};
  for (const adapter of adapters) {
    const policy = getModelFallbackPolicyForProvider(adapter.name);
    effectiveByProvider[adapter.name] = {
      ...policy.effective,
      suppressed: policy.suppressed,
      ...(policy.suppression_reason ? { suppression_reason: policy.suppression_reason } : {}),
    };
  }
  return effectiveByProvider;
}

const makeModelBodyTransform = createModelBodyTransformFactory({
  modelAliases: MODEL_ALIASES,
  modelPolicyConfig: MODEL_POLICY_CONFIG,
});

module.exports = {
  MODEL_ALIASES,
  filterAvailableModelsToConfiguredProviders,
  MODEL_FALLBACK,
  MODEL_POLICY_CONFIG,
  parseModelFallbackConfig,
  makeModelBodyTransform,
  filterResolvableAliases,
  getEffectiveModelFallbackForReflect,
};
