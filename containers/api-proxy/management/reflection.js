'use strict';

const { getCatalogueLoader } = require('../catalogue-loader');
const {
  getModelApiMappingReflect,
  isNativeMaintainedEndpointScope,
  lookupExactModelEndpoints,
  lookupModelRoutingMetadata,
} = require('../model-api-mapping');
const { isModelPermittedByPolicy } = require('../guards/model-policy-guard');
const {
  canonicalizeAgentEndpoint,
  normalizeModel,
} = require('../routing-catalogue');
const { getReasoningScope } = require('../model-reasoning');
const {
  endpointsToProtocols,
  getModelRoutingChoices,
  normalizeRoutingEndpoints,
} = require('../routing-candidates');
const { reflectScopedAuto } = require('../scoped-auto-model');
const { projectModelDecisionDiagnostics } = require('../model-decision-diagnostics');
const { getAutomaticModelEligibilityBlock } = require('../automatic-model-eligibility');
const { getSupportedSelectorProviders, isSupportedSelectorAdapter } = require('../tier-model-selector');

function filterModelCatalogue(entries, provider, modelPolicy, getModel) {
  if (!Array.isArray(entries) || !modelPolicy ||
      (!modelPolicy.allowedModels?.length && !modelPolicy.disallowedModels?.length)) {
    return entries;
  }
  return entries.filter(entry => {
    const model = getModel(entry);
    return typeof model !== 'string' || isModelPermittedByPolicy(
      model,
      modelPolicy.allowedModels ?? null,
      modelPolicy.disallowedModels ?? null,
      provider,
    );
  });
}

/** Publish a limit only as the provider reported it; anything else is unknown. */
function reportedTokenLimit(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function buildRoutingModelMetadata(provider, modelIds, runtimeRecords, scope, routingEndpoints = null) {
  if (!Array.isArray(modelIds)) return null;
  const allowedProtocols = routingEndpoints == null
    ? null
    : endpointsToProtocols(normalizeRoutingEndpoints(routingEndpoints, 'routing.endpoints'));
  const runtimeById = new Map(
    (Array.isArray(runtimeRecords) ? runtimeRecords : [])
      .filter(record => typeof record?.id === 'string')
      .map(record => [record.id.toLowerCase(), record]),
  );
  return modelIds.map(id => {
    const runtime = runtimeById.get(id.toLowerCase());
    const maintained = scope?.deployment === undefined &&
      (scope?.channel === undefined || scope.channel === 'native-api')
      ? lookupModelRoutingMetadata(id, provider)
      : null;
    const endpointMapping = isNativeMaintainedEndpointScope(provider, scope)
      ? lookupExactModelEndpoints(id, provider)
      : null;
    const normalized = normalizeModel(id, runtime, provider, scope);
    const efforts = Array.isArray(normalized.efforts) ? normalized.efforts : null;
    const rawEndpoints = Array.isArray(runtime?.supportedEndpoints)
      ? runtime.supportedEndpoints
      : (endpointMapping?.endpoints || []).filter(endpoint =>
        !(provider === 'gemini' &&
          endpoint === 'generate_content' &&
          Array.isArray(runtime?.supportedGenerationMethods) &&
          !runtime.supportedGenerationMethods.includes('generateContent')),
      );
    const endpoints = allowedProtocols
      ? [...new Set(rawEndpoints.map(canonicalizeAgentEndpoint))]
      : rawEndpoints;
    const runtimeHasMetadata = Array.isArray(runtime?.supportedReasoningEfforts) ||
      Array.isArray(runtime?.capabilities?.supports?.reasoning_effort) ||
      runtime?.capabilities?.supports?.reasoningEffort === false ||
      Array.isArray(runtime?.supportedEndpoints) ||
      Array.isArray(runtime?.supportedGenerationMethods) ||
      typeof runtime?.modelPickerEnabled === 'boolean' ||
      (Number.isInteger(runtime?.capabilities?.limits?.max_context_window_tokens) &&
        runtime.capabilities.limits.max_context_window_tokens > 0);
    const hasMaintainedMetadata = maintained !== null || endpointMapping?.contextWindowTokens !== undefined;
    const choiceConstraints = provider === 'gemini' ? { requiresTools: true } : {};
    const candidateMetadataComplete = getModelRoutingChoices(normalized, provider, null, choiceConstraints).length > 0 ||
      (allowedProtocols !== null && getModelRoutingChoices(normalized, provider, allowedProtocols, choiceConstraints).length > 0);
    const automaticSelectionBlock = getAutomaticModelEligibilityBlock(runtime, id, provider, scope);
    const limits = runtime?.capabilities?.limits;
    return {
      model_id: id,
      source: runtimeHasMetadata && hasMaintainedMetadata
        ? 'provider+maintained'
        : (runtimeHasMetadata ? 'provider' : (hasMaintainedMetadata ? 'maintained' : 'incomplete')),
      supported_endpoints: endpoints,
      ...(endpointMapping?.protocols ? { maintained_protocols: endpointMapping.protocols } : {}),
      supported_reasoning_efforts: efforts,
      context_window_tokens: normalized.contextWindow ?? null,
      max_output_tokens: reportedTokenLimit(limits?.max_output_tokens),
      max_prompt_tokens: reportedTokenLimit(limits?.max_prompt_tokens),
      candidate_metadata_complete: candidateMetadataComplete,
      ...(provider === 'copilot' && runtime?.modelPickerEnabled === false
        ? { candidate_metadata_reason: 'Model is not enabled in the Copilot model picker' }
        : {}),
      automatic_selection_eligible: automaticSelectionBlock === null,
      ...(automaticSelectionBlock ? { automatic_selection_reason: automaticSelectionBlock } : {}),
    };
  });
}

function adapterReasoningScope(adapter) {
  const rawScope = getReasoningScope(
    adapter.name, adapter.getTargetHost?.(), adapter.getTargetScheme?.(),
  );
  return adapter.name === 'gemini' &&
    rawScope.deployment === undefined &&
    !isSupportedSelectorAdapter(adapter, 'gemini')
    ? {
      ...rawScope,
      deployment: `${adapter.getTargetScheme?.() || 'https'}://${String(adapter.getTargetHost?.() || '').toLowerCase()}${adapter.getBasePath?.() || ''}${adapter.getOidcProvider?.() ? '#oidc' : ''}`,
    }
    : rawScope;
}

function createReflectEndpoints({
  getAdapters,
  getCachedModels,
  getRuntimeModelMetadata = () => ({}),
  getRoutingModelMetadata,
  getModelAliases,
  getRoutingEndpointScope = () => null,
  modelPolicy = null,
  isModelFetchComplete,
  getModelFallback,
  getEffectiveModelFallback,
  getAiCreditsUsage,
  getTimeoutSteeringUsage = () => null,
  getMaxRunsUsage,
  getMaxCacheMissesUsage,
  getPermissionDeniedUsage,
  getRoutingState = () => null,
  routerBacked = false,
  diagnosticsContext = 'unknown',
  getRecentModelDecisions = () => null,
}) {
  const getPrivateRoutingModelMetadata = getRoutingModelMetadata || getRuntimeModelMetadata;

  /**
   * Build the reflection response describing all proxy endpoints and their available models.
   *
   * @returns {{ endpoints: Array<object>, models_fetch_complete: boolean, model_aliases: object|null }}
   */
  return function reflectEndpoints() {
    const adapters = getAdapters();
    const cachedModels = getCachedModels();
    const runtimeModelMetadata = getRuntimeModelMetadata();
    const routingModelMetadata = getPrivateRoutingModelMetadata();
    const modelAliases = getModelAliases();
    const routingEndpointScope = getRoutingEndpointScope();
    const reflection = {
      endpoints: adapters.map(adapter => {
        const info = adapter.getReflectionInfo();
        const scope = adapterReasoningScope(adapter);
        const providerModels = info.models_cache_key !== null
          ? (cachedModels[info.models_cache_key] || null)
          : null;
        const models = filterModelCatalogue(providerModels, adapter.name, modelPolicy, model => model);
        const modelMetadata = filterModelCatalogue(
          runtimeModelMetadata[adapter.name] || null,
          adapter.name,
          modelPolicy,
          record => record?.id,
        );
        const privateRoutingModelMetadata = filterModelCatalogue(
          routingModelMetadata[adapter.name] || null,
          adapter.name,
          modelPolicy,
          record => record?.id,
        );
        return {
          provider:   info.provider,
          port:       info.port,
          base_url:   info.base_url,
          configured: info.configured,
          models,
          model_metadata: modelMetadata,
          automatic_model_selection: reflectScopedAuto(
            adapter.name, models, privateRoutingModelMetadata, modelPolicy, { scope },
          ),
          ...(adapter.name === 'copilot' ? {
            copilot_native_auto: {
              supported: false,
              reason: 'native_launch_contract_unavailable',
              message: 'Copilot CLI --auto-tier is not supported by AWF\'s offline/BYOK launch. ' +
                'Use gh-aw engine.model-routing or a concrete model without --auto-tier. ' +
                'See https://github.com/github/gh-aw/issues/74970.',
            },
          } : {}),
          routing_models: buildRoutingModelMetadata(
            adapter.name,
            models,
            privateRoutingModelMetadata,
            scope,
            routingEndpointScope?.provider === adapter.name ? routingEndpointScope.endpoints : null,
          ),
          models_url: info.models_url,
          ...(info.auth_type !== undefined && { auth_type: info.auth_type }),
          ...(info.credential_kind !== undefined && { credential_kind: info.credential_kind }),
          ...(info.selected_scheme !== undefined && { selected_scheme: info.selected_scheme }),
          ...(info.inference_credential_source !== undefined && { inference_credential_source: info.inference_credential_source }),
          ...(info.inference_selected_scheme !== undefined && { inference_selected_scheme: info.inference_selected_scheme }),
          ...(info.integration_id_source !== undefined && { integration_id_source: info.integration_id_source }),
        };
      }),
      models_fetch_complete: isModelFetchComplete(),
      model_aliases: modelAliases ? modelAliases.models : null,
      model_fallback: getModelFallback(),
      model_fallback_effective: getEffectiveModelFallback(),
      ai_credits: getAiCreditsUsage(),
      time_steering: getTimeoutSteeringUsage(),
      runs: getMaxRunsUsage(),
      cache_misses: getMaxCacheMissesUsage(),
      permission_denied: getPermissionDeniedUsage(),
      model_api_mapping: getModelApiMappingReflect(),
      routing: getRoutingState(),
      baseline_pricing: true,
      model_selector: {
        endpoint: '/select-model',
        method: 'POST',
        supported_providers: getSupportedSelectorProviders(adapters),
        router_backed: Boolean(routerBacked),
      },
      model_catalogue: getCatalogueLoader().reflect(),
    };
    try {
      reflection.model_decision_diagnostics = projectModelDecisionDiagnostics(reflection, {
        context: diagnosticsContext, recent: getRecentModelDecisions(),
        runtimeMetadata: routingModelMetadata,
      });
    } catch (error) {
      if (error?.code === 'pricing_resolution_error') throw error;
      // Unavailable additive diagnostics must not change legacy reflection or
      // expose exception text. Absence is not permission or zero-cost evidence.
    }
    return reflection;
  };
}

module.exports = { adapterReasoningScope, buildRoutingModelMetadata, createReflectEndpoints };
