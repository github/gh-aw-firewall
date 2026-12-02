'use strict';

const {
  parseModelAliases,
  filterResolvableAliases,
  filterAvailableModelsToConfiguredProviders,
} = require('./model-resolver');
const { hasCustomCopilotAutoAliasOverride } = require('./model-alias-config');
const {
  rewriteModelInBody,
  isCopilotAutoResponsesRequest,
  rewriteCopilotAutoResponsesModelInBody,
} = require('./model-body-rewriter');
const { sanitizeForLog, logRequest } = require('./logging');
const { diag } = require('./token-persistence');
const {
  ALLOWED_MODELS,
  DISALLOWED_MODELS,
} = require('./guards/model-policy-guard');
const { parseScopedAutoRequest, rewriteScopedAutoRequest, pickerError } = require('./scoped-auto-model');
const { parseBodyAsObject } = require('./body-utils');
const { resolveModelSelector } = require('./model-selector');
const { captureRuntimePricing } = require('./runtime-model-catalog');
const { pinRequestEligibility, isModelEligible, isModelHarnessEligible } = require('./model-eligibility');
const { getReasoningScope } = require('./model-reasoning');
const { isDecisionOnlyModel } = require('./decision-model-endpoints');
const { getFallbackModels } = require('./model-fallback-chain');
const { stripRedundantProviderPrefix } = require('./model-utils');
const { splitModelParameters } = require('./model-parameters');

const MODEL_ALIASES_RAW = (process.env.AWF_MODEL_ALIASES || '').trim() || undefined;
const MODEL_ALIASES = parseModelAliases(MODEL_ALIASES_RAW);
const DEFAULT_MODEL_FALLBACK = Object.freeze({ enabled: true, excludeEngines: Object.freeze([]) });
const RESOLUTION_REFRESH_COOLDOWN_MS = 30_000;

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

function hasStrictFallbackOptOutAlias(aliasModels, requestedModel, provider) {
  if (!aliasModels) return false;
  const rawModel = typeof requestedModel === 'string' ? requestedModel : '';
  const normalizedKey = stripRedundantProviderPrefix(
    splitModelParameters(rawModel).baseModel,
    provider,
  ).toLowerCase();
  if (provider === 'copilot' && normalizedKey === 'auto') return false;
  const matchedKey = Object.keys(aliasModels)
    .find(name => name.toLowerCase() === normalizedKey);
  return matchedKey !== undefined && aliasModels[matchedKey]?.fallback === false;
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

function makeModelBodyTransform(
  provider,
  cachedModels,
  refreshProviderModelsForResolution,
  getConfiguredModelCacheKeys,
  getRuntimeModels = () => [],
  isNativeCopilot = false,
) {
  const canRouteCopilotAutoResponses = provider === 'copilot' && isNativeCopilot === true;
  let lastAliasRefreshAt = null;
  const resolvableModels = () => (
    getConfiguredModelCacheKeys
      ? filterAvailableModelsToConfiguredProviders(cachedModels, getConfiguredModelCacheKeys())
      : cachedModels
  );
  return async (body, req) => {
    const eligibilityRequest = req || {};
    pinRequestEligibility(eligibilityRequest);
    const updateResolutionMetadata = () => {
      const currentRuntimePricing = captureRuntimePricing();
      if (Object.hasOwn(currentRuntimePricing, provider)) {
        eligibilityRequest.awfRuntimePricing = {
          ...(eligibilityRequest.awfRuntimePricing || {}),
          [provider]: currentRuntimePricing[provider],
        };
      }
    };
    const refreshModels = async () => {
      await refreshProviderModelsForResolution(provider);
      updateResolutionMetadata();
    };
    const parsedRequestBody = parseBodyAsObject(body);
    const requestedModel = parsedRequestBody?.model;
    // Keep an explicit incompatible model intact so the normal guard order
    // reports it; alias resolution must not silently replace it.
    if (typeof requestedModel === 'string' && !isModelHarnessEligible(requestedModel, provider, eligibilityRequest)) return null;
    const eligibleIds = route => resolvableModels()[route]?.filter(id =>
      isModelEligible(id, route, eligibilityRequest, { inputMode: 'native' }));
    const eligibleRecords = route => (getRuntimeModels(route) || []).filter(record =>
      isModelEligible(record.id, route, eligibilityRequest, { inputMode: 'native' }));
    const requestScope = getReasoningScope(
      provider,
      req?.awfFallbackTarget?.targetHost,
      req?.awfFallbackTarget?.targetScheme,
      eligibilityRequest,
    );
    const getSelectorOptions = () => ({
      scope: requestScope,
      eligibilityRequest,
      runtimeCatalog: eligibilityRequest.awfRuntimePricing,
    });
    let result = null;
    const scopedAuto = parseScopedAutoRequest(body, req, provider);
    if (scopedAuto) {
      const resolveScopedAuto = () => rewriteScopedAutoRequest(
        scopedAuto, provider, eligibleIds(provider), eligibleRecords(provider), MODEL_POLICY_CONFIG, getSelectorOptions(),
      );
      result = resolveScopedAuto();
      if (!result) {
        await refreshModels();
        result = resolveScopedAuto();
      }
      if (!result) {
        throw pickerError(
          `No available ${scopedAuto.modelProvider} model on the configured ${provider} backend advertises support for /${scopedAuto.endpoint} and satisfies model policy. Check /reflect, endpoint model metadata, and allowed/disallowed models.`,
          'scoped_auto_model_unavailable',
          503,
        );
      }
      req.awfScopedAuto = true;
    }
    const resolveWithAliases = async (aliasOptions = {}) => {
      const aliasModels = () => {
        const models = resolvableModels();
        if (!aliasOptions.allowCopilotAutoAlias || !models.copilot) return models;
        return {
          ...models,
          copilot: models.copilot.filter(id =>
            !isDecisionOnlyModel(id, 'copilot', requestScope, eligibilityRequest.awfRuntimePricing)),
        };
      };
      let resolved = rewriteModelInBody(
        body, provider, MODEL_ALIASES.models, aliasModels(),
        null, MODEL_POLICY_CONFIG, eligibilityRequest, aliasOptions,
      );
      if (!resolved) {
        const now = Date.now();
        if (lastAliasRefreshAt === null || now - lastAliasRefreshAt >= RESOLUTION_REFRESH_COOLDOWN_MS) {
          await refreshModels();
          lastAliasRefreshAt = Date.now();
          resolved = rewriteModelInBody(
            body, provider, MODEL_ALIASES.models, aliasModels(),
            null, MODEL_POLICY_CONFIG, eligibilityRequest, aliasOptions,
          );
        }
      }
      return resolved;
    };
    const copilotAutoResponses = !result &&
      canRouteCopilotAutoResponses &&
      isCopilotAutoResponsesRequest(body, req);
    const hasExplicitCopilotAutoOverride = copilotAutoResponses &&
      Boolean(MODEL_ALIASES) &&
      hasCustomCopilotAutoAliasOverride(MODEL_ALIASES.models);
    let aliasesEvaluated = false;
    if (hasExplicitCopilotAutoOverride) {
      aliasesEvaluated = true;
      result = await resolveWithAliases({ allowCopilotAutoAlias: true });
      if (!result) {
        const error = new Error('Configured apiProxy.models.auto override has no eligible model for GitHub Copilot Responses');
        error.statusCode = 503;
        error.code = 'copilot_auto_responses_model_unavailable';
        error.type = 'service_unavailable';
        throw error;
      }
    }
    if (!result && copilotAutoResponses && !hasExplicitCopilotAutoOverride) {
      const getAutoResolution = () => rewriteCopilotAutoResponsesModelInBody(
        body,
        eligibleIds('copilot'),
        eligibleRecords('copilot'),
        MODEL_POLICY_CONFIG,
        getSelectorOptions(),
      );
      result = getAutoResolution();
      if (!result) {
        await refreshModels();
        result = getAutoResolution();
      }
      if (!result) {
        const error = new Error('No available GitHub Copilot model supports Responses');
        error.statusCode = 503;
        error.code = 'copilot_auto_responses_model_unavailable';
        error.type = 'service_unavailable';
        throw error;
      }
    }
    if (!result) {
      const parsed = parseBodyAsObject(body);
      const selectModel = () => resolveModelSelector(
        parsed?.model, provider, resolvableModels()[provider], getRuntimeModels(provider),
        MODEL_ALIASES?.models, MODEL_POLICY_CONFIG, eligibilityRequest,
      );
      let selectedModel;
      try {
        selectedModel = selectModel();
      } catch (error) {
        if (error.code !== 'unsupported_model_selector' || error.catalogRefreshable === false ||
          Array.isArray(parsed?.model)) throw error;
        await refreshModels();
        selectedModel = selectModel();
      }
      if (selectedModel) {
        const originalModel = req?.awfRequestedModelSelector ?? parsed.model;
        parsed.model = selectedModel.resolvedModel;
        result = {
          ...selectedModel,
          body: Buffer.from(JSON.stringify(parsed), 'utf8'),
          originalModel,
        };
        req?.awfRouting?.onModelSelectorResolution?.(result.body);
        logRequest('info', 'model_selector_resolution', {
          requested_selector: sanitizeForLog(originalModel),
          selected_provider: provider,
          resolved_model: sanitizeForLog(selectedModel.resolvedModel),
        });
        diag('model_selector_resolution', {
          requested_selector: sanitizeForLog(originalModel),
          selected_provider: provider,
          resolved_model: sanitizeForLog(selectedModel.resolvedModel),
        });
      }
    }
    if (!result && MODEL_ALIASES && !aliasesEvaluated) {
      result = await resolveWithAliases();
    }
    if (req && (
      result?.aliasKeys?.some(aliasKey => {
        const key = Object.keys(MODEL_ALIASES?.models || {})
          .find(name => name.toLowerCase() === aliasKey.toLowerCase());
        return key !== undefined && MODEL_ALIASES.models[key]?.fallback === false;
      }) ||
      (!result && parsedRequestBody && hasStrictFallbackOptOutAlias(MODEL_ALIASES?.models, requestedModel, provider))
    )) {
      req.awfModelRecoveryDisabled = true;
    }
    if (req) updateResolutionMetadata();
    if (!result) return null;
    if (req && result.eligibilityDecision) {
      req.awfSelectedModelEligibility = Object.freeze({
        model: result.resolvedModel, provider, decision: result.eligibilityDecision,
      });
    }
    // Store ranked candidates on the request object so endpoint-blocked retry
    // logic can fall back to the next candidate without re-resolving.
    if (req && Array.isArray(result.candidates)) {
      req.awfModelCandidates = result.candidates;
    }
    if (req && Array.isArray(result.candidateEntries)) {
      req.awfModelCandidateEntries = result.candidateEntries;
    }
    if (req && result.identity) req.awfModelIdentity = result.identity;
    const originalModel = sanitizeForLog(result.originalModel) || '(none)';
    const resolvedModel = sanitizeForLog(result.resolvedModel);
    for (const line of result.log) {
      logRequest('info', 'model_resolution', { message: line, provider });
      diag('model_alias_resolution_step', {
        provider,
        original_model: originalModel,
        resolved_model: resolvedModel,
        step: line,
      });
    }
    logRequest('info', 'model_rewrite', {
      provider,
      original_model: originalModel,
      resolved_model: resolvedModel,
    });
    diag('model_alias_rewrite', {
      provider,
      original_model: originalModel,
      resolved_model: resolvedModel,
      resolution_steps: result.log,
    });
    return result.body;
  };
}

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
