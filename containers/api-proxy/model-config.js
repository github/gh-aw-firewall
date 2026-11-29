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
const { getCopilotModelFallbackPolicy } = require('./providers/copilot-auth');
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

const MODEL_ALIASES_RAW = (process.env.AWF_MODEL_ALIASES || '').trim() || undefined;
const MODEL_ALIASES = parseModelAliases(MODEL_ALIASES_RAW);
const DEFAULT_MODEL_FALLBACK = Object.freeze({ enabled: true, strategy: 'middle_power', excludeEngines: Object.freeze([]) });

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

function parseModelFallbackConfig(rawConfig) {
  if (!rawConfig) return { ...DEFAULT_MODEL_FALLBACK, excludeEngines: [] };
  try {
    const parsed = JSON.parse(rawConfig);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...DEFAULT_MODEL_FALLBACK, excludeEngines: [] };
    }
    const enabled = parsed.enabled === undefined ? true : Boolean(parsed.enabled);
    const strategy = typeof parsed.strategy === 'string' && parsed.strategy.trim()
      ? parsed.strategy.trim()
      : DEFAULT_MODEL_FALLBACK.strategy;
    const excludeEngines = parseExcludeEngines(parsed.excludeEngines);
    return { enabled, strategy, excludeEngines };
  } catch {
    return { ...DEFAULT_MODEL_FALLBACK, excludeEngines: [] };
  }
}

const MODEL_FALLBACK_RAW = (process.env.AWF_MODEL_FALLBACK || '').trim() || undefined;
const MODEL_FALLBACK = parseModelFallbackConfig(MODEL_FALLBACK_RAW);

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

logRequest('info', 'startup', {
  message: 'Model fallback policy loaded',
  model_fallback: MODEL_FALLBACK,
});

function getModelFallbackPolicyForProvider(provider) {
  if (MODEL_FALLBACK.excludeEngines && MODEL_FALLBACK.excludeEngines.includes(provider.toLowerCase())) {
    return {
      effective: { ...MODEL_FALLBACK, enabled: false },
      suppressed: true,
      suppression_reason: 'excluded_by_config',
    };
  }
  if (provider !== 'copilot') {
    return { effective: MODEL_FALLBACK, suppressed: false };
  }
  return getCopilotModelFallbackPolicy(MODEL_FALLBACK, process.env);
}

function getModelFallbackForProvider(provider) {
  return getModelFallbackPolicyForProvider(provider).effective;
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
  const providerModelFallback = getModelFallbackForProvider(provider);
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
    const requestedModel = parseBodyAsObject(body)?.model;
    // Keep an explicit incompatible model intact so the normal guard order
    // reports it; alias or family fallback must not silently replace it.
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
      let resolved = rewriteModelInBody(
        body, provider, MODEL_ALIASES.models, resolvableModels(),
        providerModelFallback, MODEL_POLICY_CONFIG, eligibilityRequest, aliasOptions,
      );
      if (!resolved || (resolved.fallback && resolved.fallback.activated)) {
        await refreshModels();
        resolved = rewriteModelInBody(
          body, provider, MODEL_ALIASES.models, resolvableModels(),
          providerModelFallback, MODEL_POLICY_CONFIG, eligibilityRequest, aliasOptions,
        );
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
    if (req && result?.aliasKeys?.some(aliasKey => {
      const key = Object.keys(MODEL_ALIASES?.models || {})
        .find(name => name.toLowerCase() === aliasKey.toLowerCase());
      return key !== undefined && MODEL_ALIASES.models[key]?.fallback === false;
    })) {
      req.awfModelRecoveryDisabled = true;
    }
    if (req) updateResolutionMetadata();
    if (!result) return null;
    if (req && (result.automaticReplacement === true || result.fallback?.activated === true ||
        result.fallback?.reason === 'family_version_fallback')) {
      req.awfResolverFallback = Object.freeze({
        provider, fromModel: result.originalModel, originalModel: result.originalModel, model: result.resolvedModel,
        candidates: Object.freeze(Array.isArray(result.candidates) ? [...result.candidates] : [result.resolvedModel]),
      });
    }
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
    const deprecatedMechanism = result.deprecatedSubstitution ||
      (providerModelFallback.enabled && result.fallback?.activated ? 'middle_power' : null);
    if (deprecatedMechanism) {
      const modelLess = !result.originalModel;
      logRequest('warn', 'model_substitution_deprecated', {
        provider,
        mechanism: deprecatedMechanism,
        original_model: originalModel,
        resolved_model: resolvedModel,
        message: modelLess
          ? `Implicit ${deprecatedMechanism} substitution for model-less requests is deprecated and will be removed in a future AWF release. Configure apiProxy.models[""] or send a concrete model ID.`
          : `Implicit ${deprecatedMechanism} substitution ("${originalModel}" → "${resolvedModel}") is deprecated and will be removed in a future AWF release. Configure an explicit apiProxy.models alias, fallbackModels chain, or POST /select-model instead.`,
      });
    }
    if (providerModelFallback.enabled && result.fallback) {
      if (result.fallback.activated) {
        logRequest('warn', 'model_fallback_activated', {
          provider,
          original_model: originalModel,
          fallback_model: resolvedModel,
          reason: result.fallback.reason,
          available_models_count: result.fallback.available_models_count,
          selection_method: result.fallback.selection_method,
        });
        logRequest('debug', 'model_fallback_candidates', {
          provider,
          original_model: originalModel,
          candidates: result.fallback.candidates,
          selection_method: result.fallback.selection_method,
        });
      } else {
        logRequest('info', 'model_fallback_skipped', {
          provider,
          original_model: originalModel,
          reason: result.fallback.reason,
          selection_method: result.fallback.selection_method,
        });
      }
    }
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
