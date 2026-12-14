'use strict';

const { filterAvailableModelsToConfiguredProviders } = require('./model-resolver');
const { hasCustomCopilotAutoAliasOverride } = require('./model-alias-config');
const {
  createCopilotRequestCompatibilityContext,
  buildAliasEndpointCompatibilityError,
} = require('./model-candidate-selection');
const {
  rewriteModelInBody,
  isCopilotAutoResponsesRequest,
  rewriteCopilotAutoResponsesModelInBody,
} = require('./model-body-rewriter');
const { sanitizeForLog, logRequest } = require('./logging');
const { diag } = require('./token-persistence');
const { parseScopedAutoRequest, rewriteScopedAutoRequest, pickerError } = require('./scoped-auto-model');
const { parseBodyAsObject } = require('./body-utils');
const { resolveModelSelector } = require('./model-selector');
const { captureRuntimePricing } = require('./runtime-model-catalog');
const { pinRequestEligibility, isModelEligible, isModelHarnessEligible } = require('./model-eligibility');
const { getReasoningScope } = require('./model-reasoning');
const { isDecisionOnlyModel } = require('./decision-model-endpoints');
const { stripRedundantProviderPrefix } = require('./model-utils');
const { splitModelParameters } = require('./model-parameters');

const RESOLUTION_REFRESH_COOLDOWN_MS = 30_000;

function createResolutionContext(state, body, req, eligibilityRequest, parsedRequestBody) {
  const { provider, resolvableModels, getRuntimeModels, refreshProviderModelsForResolution } = state;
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
  const requestCompatibility = provider === 'copilot'
    ? createCopilotRequestCompatibilityContext({
      body,
      url: eligibilityRequest?.url,
      method: eligibilityRequest?.method,
      eligibilityRequest,
      runtimeModels: () => getRuntimeModels(provider),
    })
    : null;
  const getSelectorOptions = () => ({
    scope: requestScope,
    eligibilityRequest,
    runtimeCatalog: eligibilityRequest.awfRuntimePricing,
  });
  return {
    state, body, req, eligibilityRequest, parsedRequestBody,
    updateResolutionMetadata, refreshModels, eligibleIds, eligibleRecords,
    requestScope, requestCompatibility, getSelectorOptions,
  };
}

function resolveScopedAutoBody(context) {
  const { body, req, eligibleIds, eligibleRecords, getSelectorOptions, refreshModels } = context;
  const { provider, modelPolicyConfig } = context.state;
  const scopedAuto = parseScopedAutoRequest(body, req, provider);
  if (!scopedAuto) return null;
  const resolveScopedAuto = () => rewriteScopedAutoRequest(
    scopedAuto, provider, eligibleIds(provider), eligibleRecords(provider), modelPolicyConfig, getSelectorOptions(),
  );
  const finishResolution = result => {
    if (!result) {
      throw pickerError(
        `No available ${scopedAuto.modelProvider} model on the configured ${provider} backend advertises support for /${scopedAuto.endpoint} and satisfies model policy. Check /reflect, endpoint model metadata, and allowed/disallowed models.`,
        'scoped_auto_model_unavailable',
        503,
      );
    }
    req.awfScopedAuto = true;
    return result;
  };
  const result = resolveScopedAuto();
  return result
    ? finishResolution(result)
    : refreshModels().then(() => finishResolution(resolveScopedAuto()));
}

function resolveCopilotAutoResponsesBody(context) {
  const { body, req, eligibleIds, eligibleRecords, getSelectorOptions, refreshModels } = context;
  const { canRouteCopilotAutoResponses, modelAliases, modelPolicyConfig } = context.state;
  if (!canRouteCopilotAutoResponses || !isCopilotAutoResponsesRequest(body, req)) return null;
  if (modelAliases && hasCustomCopilotAutoAliasOverride(modelAliases.models)) {
    return resolveAliasBody(context, { allowCopilotAutoAlias: true }).then(result => {
      if (!result) {
        const error = new Error('Configured apiProxy.models.auto override has no eligible model for GitHub Copilot Responses');
        error.statusCode = 503;
        error.code = 'copilot_auto_responses_model_unavailable';
        error.type = 'service_unavailable';
        throw error;
      }
      return result;
    });
  }
  const getAutoResolution = () => rewriteCopilotAutoResponsesModelInBody(
    body,
    eligibleIds('copilot'),
    eligibleRecords('copilot'),
    modelPolicyConfig,
    getSelectorOptions(),
  );
  const finishResolution = result => {
    if (!result) {
      const error = new Error('No available GitHub Copilot model supports Responses');
      error.statusCode = 503;
      error.code = 'copilot_auto_responses_model_unavailable';
      error.type = 'service_unavailable';
      throw error;
    }
    return result;
  };
  const result = getAutoResolution();
  return result
    ? finishResolution(result)
    : refreshModels().then(() => finishResolution(getAutoResolution()));
}

function resolveSelectorBody(context) {
  const { body, req, eligibilityRequest, requestCompatibility, refreshModels } = context;
  const { provider, resolvableModels, getRuntimeModels, modelAliases, modelPolicyConfig } = context.state;
  const parsed = parseBodyAsObject(body);
  const selectModel = () => resolveModelSelector(
    parsed?.model, provider, resolvableModels()[provider], getRuntimeModels(provider),
    modelAliases?.models, modelPolicyConfig, eligibilityRequest, { requestBody: body, requestCompatibility },
  );
  const finishResolution = selectedModel => {
    if (!selectedModel) return null;
    const originalModel = req?.awfRequestedModelSelector ?? parsed.model;
    parsed.model = selectedModel.resolvedModel;
    const result = {
      ...selectedModel,
      body: Buffer.from(JSON.stringify(parsed), 'utf8'),
      originalModel,
    };
    req?.awfRouting?.onModelSelectorResolution?.(result.body);
    context.selectorResolved = true;
    return result;
  };
  let selectedModel;
  try {
    selectedModel = selectModel();
  } catch (error) {
    if (error.code !== 'unsupported_model_selector' || error.catalogRefreshable === false ||
      Array.isArray(parsed?.model)) throw error;
    return refreshModels().then(() => finishResolution(selectModel()));
  }
  return finishResolution(selectedModel);
}

function resolveAliasBody(context, aliasOptions = {}) {
  const { body, eligibilityRequest, parsedRequestBody, requestScope, requestCompatibility, refreshModels, state } = context;
  const { provider, modelAliases, modelPolicyConfig, resolvableModels } = state;
  if (!modelAliases) return null;
  const aliasModels = () => {
    const models = resolvableModels();
    if (!aliasOptions.allowCopilotAutoAlias || !models.copilot) return models;
    return {
      ...models,
      copilot: models.copilot.filter(id =>
        !isDecisionOnlyModel(id, 'copilot', requestScope, eligibilityRequest.awfRuntimePricing)),
    };
  };
  const runRewrite = () => {
    const resolutionState = {
      blocked: false,
      ...(aliasOptions.allowCopilotAutoAlias === true ? { allowCopilotAutoAlias: true } : {}),
    };
    const rewritten = rewriteModelInBody(
      body, provider, modelAliases.models, aliasModels(),
      null, modelPolicyConfig, eligibilityRequest,
      { ...aliasOptions, requestCompatibility, resolutionState },
    );
    return { rewritten, rejection: resolutionState.endpointCompatibilityRejection || null };
  };
  const requestedModel = typeof parsedRequestBody?.model === 'string' ? parsedRequestBody.model : '';
  const finalize = ({ rewritten, rejection }) => {
    if (rewritten) return rewritten;
    if (rejection && !aliasOptions.allowCopilotAutoAlias) {
      throw buildAliasEndpointCompatibilityError(rejection, requestedModel);
    }
    return null;
  };
  const initial = runRewrite();
  if (!initial.rewritten) {
    const now = Date.now();
    if (state.lastAliasRefreshAt === null || now - state.lastAliasRefreshAt >= RESOLUTION_REFRESH_COOLDOWN_MS) {
      return refreshModels().then(() => {
        state.lastAliasRefreshAt = Date.now();
        return finalize(runRewrite());
      });
    }
  }
  return Promise.resolve().then(() => finalize(initial));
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

function recordResolutionOutcome(context, result) {
  const { req, parsedRequestBody, updateResolutionMetadata } = context;
  const { provider, modelAliases } = context.state;
  if (context.selectorResolved) {
    const details = {
      requested_selector: sanitizeForLog(result.originalModel),
      selected_provider: provider,
      resolved_model: sanitizeForLog(result.resolvedModel),
    };
    logRequest('info', 'model_selector_resolution', details);
    diag('model_selector_resolution', details);
  }
  if (req && (
    result?.aliasKeys?.some(aliasKey => {
      const key = Object.keys(modelAliases?.models || {})
        .find(name => name.toLowerCase() === aliasKey.toLowerCase());
      return key !== undefined && modelAliases.models[key]?.fallback === false;
    }) ||
    (!result && parsedRequestBody && hasStrictFallbackOptOutAlias(modelAliases?.models, parsedRequestBody.model, provider))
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
}

function createModelBodyTransformFactory({ modelAliases, modelPolicyConfig }) {
  return function makeModelBodyTransform(
    provider,
    cachedModels,
    refreshProviderModelsForResolution,
    getConfiguredModelCacheKeys,
    getRuntimeModels = () => [],
    isNativeCopilot = false,
  ) {
    const state = {
      provider, modelAliases, modelPolicyConfig, getRuntimeModels, refreshProviderModelsForResolution,
      canRouteCopilotAutoResponses: provider === 'copilot' && isNativeCopilot === true,
      lastAliasRefreshAt: null,
      resolvableModels: () => (
        getConfiguredModelCacheKeys
          ? filterAvailableModelsToConfiguredProviders(cachedModels, getConfiguredModelCacheKeys())
          : cachedModels
      ),
    };
    return async (body, req) => {
      const eligibilityRequest = req || {};
      pinRequestEligibility(eligibilityRequest);
      const parsedRequestBody = parseBodyAsObject(body);
      const requestedModel = parsedRequestBody?.model;
      // Keep an explicit incompatible model intact so the normal guard order
      // reports it; alias resolution must not silently replace it.
      if (typeof requestedModel === 'string' && !isModelHarnessEligible(requestedModel, provider, eligibilityRequest)) return null;
      const context = createResolutionContext(state, body, req, eligibilityRequest, parsedRequestBody);
      let result = null;
      // Skipped strategies must not yield before alias refresh starts.
      for (const resolveBody of [
        resolveScopedAutoBody,
        resolveCopilotAutoResponsesBody,
        resolveSelectorBody,
        resolveAliasBody,
      ]) {
        const outcome = resolveBody(context);
        result = outcome instanceof Promise ? await outcome : outcome;
        if (result) break;
      }
      return recordResolutionOutcome(context, result);
    };
  };
}

module.exports = { createModelBodyTransformFactory };
