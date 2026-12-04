'use strict';

const { createRoutingError } = require('./routing-errors');
const { isNativeMaintainedEndpointScope, lookupExactModelEndpoints, lookupModelRoutingMetadata } = require('./model-api-mapping');
const {
  createModelReasoningIndex, getReasoningScope, resolveModelReasoning, pinModelReasoning, NATIVE_PROVIDER_HOSTS,
} = require('./model-reasoning');
const { getAutomaticModelEligibilityBlock } = require('./automatic-model-eligibility');
const { buildUpstreamPath, DECISIONS_PATH, getDecisionProtocol, SYSTEM_ONE_PATH } = require('./proxy-utils');

function isNativeAdapter(adapter, provider) {
  if (
    !adapter ||
    adapter.name !== provider ||
    typeof adapter.isEnabled !== 'function' ||
    adapter.isEnabled() !== true
  ) return false;
  if (provider === 'copilot') {
    return adapter.getRoutingProviderIdentity?.() === 'github-copilot';
  }
  if (!Object.hasOwn(NATIVE_PROVIDER_HOSTS, provider)) return false;
  if (typeof adapter.getTargetHost !== 'function') return false;
  const targetHost = adapter.getTargetHost();
  const targetScheme = adapter.getTargetScheme?.();
  return typeof targetHost === 'string' &&
    targetHost.toLowerCase() === NATIVE_PROVIDER_HOSTS[provider] &&
    (targetScheme === undefined || targetScheme === 'https');
}

const LIVE_ENDPOINT_MODELS = new WeakSet();

const PROTOCOL_TO_CANONICAL_ENDPOINT = Object.freeze({
  responses: '/responses',
  'chat-completions': '/chat/completions',
  messages: '/v1/messages',
  'generate-content': '/v1beta/models/:generateContent',
});

function recognizeAgentEndpointProtocol(endpoint) {
  if (typeof endpoint !== 'string' || /^[a-z][a-z0-9+.-]*:/i.test(endpoint)) return null;
  if (
    endpoint === 'generate_content' ||
    endpoint === 'generate-content' ||
    endpoint === '/v1beta/models/:generateContent' ||
    /\/models\/[^/:?]+:(?:generateContent|streamGenerateContent)$/.test(endpoint)
  ) {
    return 'generate-content';
  }
  if (endpoint.includes(':')) return null;
  if (endpoint === 'responses' || /\/responses$/.test(endpoint)) return 'responses';
  if (endpoint === 'chat_completions' || /\/chat\/completions$/.test(endpoint)) return 'chat-completions';
  if (endpoint === 'messages' || /\/messages$/.test(endpoint)) return 'messages';
  return null;
}

function canonicalizeAgentEndpoint(endpoint) {
  const protocol = recognizeAgentEndpointProtocol(endpoint);
  return protocol ? PROTOCOL_TO_CANONICAL_ENDPOINT[protocol] : endpoint;
}

function hasLiveEndpointMetadata(model) {
  return !!model && typeof model === 'object' && LIVE_ENDPOINT_MODELS.has(model);
}

function freezeModel(model) {
  if (model.efforts) Object.freeze(model.efforts);
  if (model.protocols) Object.freeze(model.protocols);
  return Object.freeze(model);
}

function normalizeModel(id, metadata, provider, scope, records, reasoningOptions) {
  const mapped = scope?.deployment === undefined &&
    (scope?.channel === undefined || scope.channel === 'native-api')
    ? lookupModelRoutingMetadata(id, provider) : null;
  // Automatic routing catalogues require affirmative exact provider-qualified
  // protocol facts in native scope when live provider endpoint metadata is absent.
  const endpointMapping = isNativeMaintainedEndpointScope(provider, scope)
    ? lookupExactModelEndpoints(id, provider)
    : null;
  const limits = metadata?.capabilities?.limits;
  const { scope: reasoningScope = scope, maintained, reasoningIndex } = reasoningOptions || {};
  const reasoning = resolveModelReasoning(id, provider, {
    records: records || (metadata ? [{ ...metadata, id: metadata.id || id }] : []),
    scope: reasoningScope,
    ...(maintained === undefined ? {} : { maintained }),
    ...(reasoningIndex ? { reasoningIndex } : {}),
  });
  const efforts = ['absent', 'unknown'].includes(reasoning.support) ? undefined : reasoning.supportedEfforts;
  const runtimeContextWindow = limits?.max_context_window_tokens;
  const contextWindow = Number.isInteger(runtimeContextWindow) && runtimeContextWindow > 0
    ? runtimeContextWindow
    : endpointMapping?.contextWindowTokens ?? mapped?.contextWindowTokens;
  const supportedEndpoints = Array.isArray(metadata?.supportedEndpoints)
    ? metadata.supportedEndpoints
    : endpointMapping?.endpoints.map(endpoint => endpointMapping.endpointPaths?.[endpoint] || endpoint);
  const protocols = Array.isArray(supportedEndpoints)
    ? supportedEndpoints.flatMap(endpoint => {
      const agentProtocol = recognizeAgentEndpointProtocol(endpoint);
      if (agentProtocol) return [agentProtocol];
      const decisionProtocol = getDecisionProtocol(endpoint);
      if (decisionProtocol) return [decisionProtocol];
      return [];
    })
    : undefined;
  const providerProtocols = scope?.deployment !== undefined
    ? new Set(['responses', 'chat-completions', 'messages', 'decisions'])
    : provider === 'anthropic'
      ? new Set(['messages'])
      : provider === 'gemini'
        ? new Set(['generate-content'])
        : provider === 'copilot'
          ? new Set(['responses', 'chat-completions', 'messages', 'decisions', 'systemone'])
          : new Set(['responses', 'chat-completions', 'decisions']);

  const geminiLacksGenerateContent = provider === 'gemini' &&
    Array.isArray(metadata?.supportedGenerationMethods) &&
    !metadata.supportedGenerationMethods.includes('generateContent');
  const filteredProtocols = Array.isArray(protocols)
    ? [...new Set(protocols.filter(protocol =>
      providerProtocols.has(protocol) &&
      !(geminiLacksGenerateContent && protocol === 'generate-content'),
    ))]
    : undefined;

  const normalized = pinModelReasoning(freezeModel({
    id,
    ...(efforts === undefined ? {} : { efforts }),
    ...(Number.isInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    ...(Array.isArray(filteredProtocols) ? { protocols: filteredProtocols } : {}),
    ...(getAutomaticModelEligibilityBlock(metadata, id, provider, scope) ? { automaticSelectionEligible: false } : {}),
    ...(typeof metadata?.modelPickerEnabled === 'boolean'
      ? { modelPickerEnabled: metadata.modelPickerEnabled }
      : {}),
  }), reasoning);
  if (Array.isArray(metadata?.supportedEndpoints)) {
    LIVE_ENDPOINT_MODELS.add(normalized);
  }
  return normalized;
}

function buildNormalizedCatalogueSnapshot({ provider, discoveredModels, runtimeModels = [], scope, systemOneUpstreamPath, decisionsUpstreamPath }) {
  const records = Array.isArray(runtimeModels) ? runtimeModels : [];
  const metadataById = new Map(
    records
      .filter(record => typeof record?.id === 'string')
      .map(record => [record.id.toLowerCase(), record]),
  );
  const reasoningIndex = createModelReasoningIndex(provider, records, scope);
  const models = discoveredModels.map(id =>
    normalizeModel(id, metadataById.get(id.toLowerCase()), provider, scope, records, { reasoningIndex }),
  );
  return Object.freeze({
    provider,
    configured: true,
    discovery: 'complete',
    ...(systemOneUpstreamPath ? { systemOneUpstreamPath } : {}),
    ...(decisionsUpstreamPath ? { decisionsUpstreamPath } : {}),
    models: Object.freeze(models),
  });
}

function createRoutingCatalogue({ getAdapter, getCopilotAdapter, getDiscoveredModels, getRuntimeModels, getKeyValidationResult }) {
  if (typeof getAdapter !== 'function' && typeof getCopilotAdapter !== 'function') {
    throw createRoutingError('routing_configuration_error', 'The routing catalogue dependencies are incomplete');
  }
  const resolveAdapter = getAdapter || (provider => provider === 'copilot' ? getCopilotAdapter?.() : null);
  if (
    typeof resolveAdapter !== 'function' ||
    typeof getDiscoveredModels !== 'function' ||
    typeof getRuntimeModels !== 'function'
  ) {
    throw createRoutingError('routing_configuration_error', 'The routing catalogue dependencies are incomplete');
  }

  return Object.freeze({
    async getSnapshot({ signal, provider = 'copilot', scope } = {}) {
      if (signal?.aborted) {
        throw createRoutingError('routing_cancelled', 'Model routing was cancelled');
      }

      const adapter = resolveAdapter(provider);
      const configured = isNativeAdapter(adapter, provider);
      const discovered = getDiscoveredModels(provider);
      if (!configured || !Array.isArray(discovered) || discovered.length === 0) {
        const validation = configured ? getKeyValidationResult?.(provider) : undefined;
        return Object.freeze({
          provider,
          configured,
          discovery: 'failed',
          // Auth rejection messages are authored by key validation, not by the upstream.
          ...(validation?.status === 'auth_rejected' ? { authRejection: validation.message } : {}),
        });
      }

      const targetHost = (provider === 'copilot' || provider === 'openai') ? adapter.getTargetHost?.() : null;
      const nativeTarget = targetHost &&
        getReasoningScope(provider, targetHost, adapter.getTargetScheme?.()).deployment === undefined;
      const basePath = nativeTarget ? adapter.getBasePath?.() || '' : '';
      return buildNormalizedCatalogueSnapshot({
        provider,
        discoveredModels: discovered,
        runtimeModels: getRuntimeModels(provider) || [],
        scope,
        systemOneUpstreamPath: nativeTarget && provider === 'copilot' ? buildUpstreamPath(SYSTEM_ONE_PATH, targetHost, basePath) : undefined,
        decisionsUpstreamPath: nativeTarget ? buildUpstreamPath(DECISIONS_PATH, targetHost, basePath) : undefined,
      });
    },
  });
}

module.exports = {
  PROTOCOL_TO_CANONICAL_ENDPOINT,
  buildNormalizedCatalogueSnapshot,
  canonicalizeAgentEndpoint,
  createRoutingCatalogue,
  hasLiveEndpointMetadata,
  isNativeAdapter,
  normalizeModel,
  recognizeAgentEndpointProtocol,
};
