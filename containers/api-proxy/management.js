'use strict';

/**
 * AWF API Proxy — Management Endpoint Handlers
 *
 * Responsibilities:
 *   1. /health — aggregate health and key-validation status
 *   2. /metrics — raw metrics snapshot
 *   3. /reflect — list all proxy endpoints with their models cache
 *   4. POST /select-model — bounded, read-only tier-fallback model selection
 *   5. handleManagementEndpoint — route the above on the designated management port
 *
 * All functions are returned by createManagementHandlers(), which accepts
 * getter callbacks for the shared server state (adapters, models cache, etc.)
 * so that this module has zero direct dependency on server.js module-level state.
 */

const { TextDecoder } = require('util');
const metrics = require('./metrics');
const { logRequest, sanitizeForLog } = require('./logging');
const { getCatalogueLoader } = require('./catalogue-loader');
const {
  getProviderDiscoveryState: defaultGetProviderDiscoveryState,
  waitForProviderDiscovery: defaultWaitForProviderDiscovery,
} = require('./key-validation');
const {
  getModelApiMappingReflect,
  lookupExactModelEndpoints,
  lookupModelRoutingMetadata,
} = require('./model-api-mapping');
const { isModelPermittedByPolicy } = require('./guards/model-policy-guard');
const {
  canonicalizeAgentEndpoint,
  isNativeMaintainedEndpointScope,
  normalizeModel,
} = require('./routing-catalogue');
const { getReasoningScope } = require('./model-reasoning');
const {
  endpointsToProtocols,
  getModelRoutingChoices,
  normalizeRoutingEndpoints,
} = require('./routing-candidates');
const { reflectScopedAuto } = require('./scoped-auto-model');
const { projectModelDecisionDiagnostics } = require('./model-decision-diagnostics');
const { getAutomaticSelectionBlock } = require('./automatic-selection');
const {
  MAX_SELECT_MODEL_BODY_BYTES,
  SELECT_MODEL_BODY_READ_TIMEOUT_MS,
  SELECT_MODEL_DISCOVERY_WAIT_MS,
  SelectModelValidationError,
  getSupportedSelectorProviders,
  selectModelForManagement,
  validateSelectModelRequest,
} = require('./tier-model-selector');

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true });

class ManagementRequestError extends Error {
  constructor(statusCode, type, message) {
    super(message);
    this.statusCode = statusCode;
    this.type = type;
  }
}

function writeJson(res, statusCode, payload, extraHeaders = {}) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  res.writeHead(statusCode, { 'Content-Type': 'application/json', ...extraHeaders });
  res.end(JSON.stringify(payload));
}

function readBoundedJsonBody(req, maxBytes, timeoutMs) {
  return new Promise((resolve, reject) => {
    const rawContentLength = req.headers?.['content-length'];
    if (rawContentLength !== undefined) {
      const parsedLength = Number(rawContentLength);
      if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
        req.pause?.();
        reject(new ManagementRequestError(
          413,
          'payload_too_large',
          `Request body exceeds ${maxBytes} byte limit`,
        ));
        return;
      }
    }

    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      req.removeListener?.('data', onData);
      req.removeListener?.('end', onEnd);
      req.removeListener?.('error', onError);
      req.removeListener?.('close', onClose);
    };

    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const succeed = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const onData = (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        req.pause?.();
        fail(new ManagementRequestError(
          413,
          'payload_too_large',
          `Request body exceeds ${maxBytes} byte limit`,
        ));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      let text;
      try {
        text = UTF8_DECODER.decode(Buffer.concat(chunks, totalBytes));
      } catch {
        fail(new ManagementRequestError(400, 'invalid_request_error', 'Request body must be valid UTF-8'));
        return;
      }
      try {
        succeed(JSON.parse(text));
      } catch {
        fail(new ManagementRequestError(400, 'invalid_request_error', 'Request body must be valid JSON'));
      }
    };

    const onError = () => {
      fail(new ManagementRequestError(400, 'invalid_request_error', 'Failed to read request body'));
    };

    const onClose = () => {
      if (!settled && !req.complete) {
        fail(new ManagementRequestError(400, 'invalid_request_error', 'Request stream closed before body completed'));
      }
    };

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        req.pause?.();
        fail(new ManagementRequestError(408, 'request_timeout', 'Timed out reading request body'));
      }, timeoutMs);
      timer.unref?.();
    }

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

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
      : (endpointMapping?.endpoints || []);
    const endpoints = allowedProtocols
      ? [...new Set(rawEndpoints.map(canonicalizeAgentEndpoint))]
      : rawEndpoints;
    const runtimeHasMetadata = Array.isArray(runtime?.supportedReasoningEfforts) ||
      Array.isArray(runtime?.capabilities?.supports?.reasoning_effort) ||
      runtime?.capabilities?.supports?.reasoningEffort === false ||
      Array.isArray(runtime?.supportedEndpoints) ||
      typeof runtime?.modelPickerEnabled === 'boolean' ||
      (Number.isInteger(runtime?.capabilities?.limits?.max_context_window_tokens) &&
        runtime.capabilities.limits.max_context_window_tokens > 0);
    const hasMaintainedMetadata = maintained !== null;
    const candidateMetadataComplete = getModelRoutingChoices(normalized, provider).length > 0 ||
      (allowedProtocols !== null && getModelRoutingChoices(normalized, provider, allowedProtocols).length > 0);
    const automaticSelectionBlock = getAutomaticSelectionBlock(runtime);
    return {
      model_id: id,
      source: runtimeHasMetadata && hasMaintainedMetadata
        ? 'provider+maintained'
        : (runtimeHasMetadata ? 'provider' : (hasMaintainedMetadata ? 'maintained' : 'incomplete')),
      supported_endpoints: endpoints,
      ...(endpointMapping?.protocols ? { maintained_protocols: endpointMapping.protocols } : {}),
      supported_reasoning_efforts: efforts,
      context_window_tokens: normalized.contextWindow ?? null,
      candidate_metadata_complete: candidateMetadataComplete,
      ...(provider === 'copilot' && runtime?.modelPickerEnabled === false
        ? { candidate_metadata_reason: 'Model is not enabled in the Copilot model picker' }
        : {}),
      automatic_selection_eligible: automaticSelectionBlock === null,
      ...(automaticSelectionBlock ? { automatic_selection_reason: automaticSelectionBlock } : {}),
    };
  });
}

/**
 * @typedef {object} ManagementDeps
 * @property {() => Array<object>}  getAdapters           - Returns registered adapters array
 * @property {() => Record<string, string[]|null>} getCachedModels - Returns model cache object
 * @property {() => Record<string, object[]>} getRuntimeModelMetadata - Returns sanitized runtime metadata
 * @property {() => Record<string, object[]>} [getRoutingModelMetadata] - Returns private runtime metadata for routing normalization
 * @property {() => boolean}        isModelFetchComplete  - Whether startup model fetch has run
 * @property {() => { complete: boolean, results: Record<string, object> }} getKeyValidationState
 * @property {() => import('./rate-limiter').RateLimiter} getLimiter
 * @property {string|undefined}     httpsProxy            - Value of HTTPS_PROXY env var at startup
 * @property {() => object|null}    getModelAliases       - Returns parsed MODEL_ALIASES (or null)
 * @property {() => { enabled: boolean, excludeEngines: string[] }} getModelFallback - Returns fallback config
 * @property {() => Record<string, { enabled: boolean, excludeEngines: string[], suppressed: boolean, suppression_reason?: string }>} getEffectiveModelFallback - Returns provider-effective fallback summary
 * @property {() => object}         getAiCreditsUsage     - Returns AI credits usage summary
 * @property {() => object}         [getTimeoutSteeringUsage] - Returns runtime steering state
 * @property {() => object}         getMaxRunsUsage        - Returns max-runs usage summary
 * @property {() => object}         getMaxCacheMissesUsage - Returns max-cache-misses usage summary
 * @property {() => object}         getPermissionDeniedUsage - Returns permission-denied usage summary
 * @property {{ allowedModels?: string[]|null, disallowedModels?: string[]|null }|null} [modelPolicy]
 * @property {() => object[]|null} [getRecentModelDecisions] - Bounded, management-safe local outcomes
 * @property {'primary-agent'|'dedicated-enclave'|'unknown'} [diagnosticsContext] - Trusted proxy context
 */

/**
 * Create management endpoint handler functions bound to the given server state.
 *
 * Returns: { healthResponse, reflectEndpoints, handleManagementEndpoint }
 *
 * @param {ManagementDeps} deps
 * @returns {{ healthResponse: Function, reflectEndpoints: Function, handleManagementEndpoint: Function }}
 */
function createManagementHandlers(deps) {
  const {
    getAdapters,
    getCachedModels,
    getRuntimeModelMetadata = () => ({}),
    getRoutingModelMetadata,
    isModelFetchComplete,
    getProviderDiscoveryState = defaultGetProviderDiscoveryState,
    waitForProviderDiscovery = defaultWaitForProviderDiscovery,
    waitForPricingCatalogue = null,
    selectModelDiscoveryWaitMs = SELECT_MODEL_DISCOVERY_WAIT_MS,
    selectModelBodyReadTimeoutMs = SELECT_MODEL_BODY_READ_TIMEOUT_MS,
    selectModelMaxBodyBytes = MAX_SELECT_MODEL_BODY_BYTES,
    codingTiers,
    eligibilityStore,
    getKeyValidationState,
    getLimiter,
    httpsProxy,
    getModelAliases,
    getModelFallback,
    getEffectiveModelFallback,
    getAiCreditsUsage,
    getTimeoutSteeringUsage = () => null,
    getMaxRunsUsage,
    getMaxCacheMissesUsage,
    getPermissionDeniedUsage,
    getRoutingState = () => null,
    getRoutingEndpointScope = () => null,
    modelPolicy = null,
    modelBudgetEnabled = false,
    getRecentModelDecisions = () => null,
    diagnosticsContext = 'unknown',
  } = deps;
  const getPrivateRoutingModelMetadata = getRoutingModelMetadata || getRuntimeModelMetadata;

  /**
   * Build the health response payload.
   *
   * @returns {object}
   */
  function healthResponse() {
    const providers = {};
    let brokerUnavailable = false;
    for (const adapter of getAdapters()) {
      const ready = adapter.renewableAuth ? adapter.isReady?.() === true : adapter.isEnabled();
      providers[adapter.name] = ready;
      if (adapter.renewableAuth && !ready) brokerUnavailable = true;
    }
    const { complete: kvComplete, results: kvResults } = getKeyValidationState();
    return {
      status: brokerUnavailable ? 'unavailable' : 'healthy',
      service: 'awf-api-proxy',
      ...(modelBudgetEnabled ? { model_budget_enforcement: true } : {}),
      squid_proxy: httpsProxy || 'not configured',
      providers,
      key_validation: { complete: kvComplete, results: kvResults },
      models_fetch_complete: isModelFetchComplete(),
      metrics_summary: metrics.getSummary(),
      rate_limits: getLimiter().getAllStatus(),
    };
  }

  /**
   * Build the reflection response describing all proxy endpoints and their available models.
   *
   * @returns {{ endpoints: Array<object>, models_fetch_complete: boolean, model_aliases: object|null }}
   */
  function reflectEndpoints() {
    const adapters = getAdapters();
    const cachedModels = getCachedModels();
    const runtimeModelMetadata = getRuntimeModelMetadata();
    const routingModelMetadata = getPrivateRoutingModelMetadata();
    const modelAliases = getModelAliases();
    const routingEndpointScope = getRoutingEndpointScope();
    const reflection = {
      endpoints: adapters.map(adapter => {
        const info = adapter.getReflectionInfo();
        const scope = getReasoningScope(
          adapter.name,
          adapter.getTargetHost?.(),
          adapter.getTargetScheme?.(),
        );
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
      model_selector: {
        endpoint: '/select-model',
        method: 'POST',
        supported_providers: getSupportedSelectorProviders(adapters),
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
  }

  async function handleSelectModel(req, res) {
    try {
      const rawBody = await readBoundedJsonBody(req, selectModelMaxBodyBytes, selectModelBodyReadTimeoutMs);
      const request = validateSelectModelRequest(rawBody);
      const result = await selectModelForManagement(request, {
        getAdapters,
        getCachedModels,
        getRoutingModelMetadata: getPrivateRoutingModelMetadata,
        getProviderDiscoveryState,
        waitForProviderDiscovery,
        waitForPricingCatalogue,
        modelPolicy,
        discoveryWaitMs: selectModelDiscoveryWaitMs,
        ...(codingTiers !== undefined ? { codingTiers } : {}),
        ...(eligibilityStore !== undefined ? { eligibilityStore } : {}),
      });
      writeJson(res, 200, result);
    } catch (error) {
      if (error instanceof ManagementRequestError || error instanceof SelectModelValidationError) {
        const shouldClose = error.statusCode === 413 || error.statusCode === 408;
        if (shouldClose && typeof res.once === 'function') {
          res.once('finish', () => req.socket?.destroy());
        }
        writeJson(
          res,
          error.statusCode,
          {
            error: {
              type: error.type,
              message: error.message,
            },
          },
          shouldClose ? { Connection: 'close' } : {},
        );
        return;
      }
      logRequest('error', 'model_selection_error', {
        code: typeof error?.code === 'string' && error.code.trim()
          ? sanitizeForLog(error.code).slice(0, 64)
          : 'unexpected_error',
      });
      writeJson(res, 500, {
        error: {
          type: 'model_selection_error',
          message: 'Model selection failed',
        },
      });
    }
  }

  /**
   * Handle management endpoints on port 10000 (/health, /metrics, /reflect, POST /select-model).
   * Returns true if the request was handled, false otherwise.
   *
   * @param {import('http').IncomingMessage} req
   * @param {import('http').ServerResponse} res
   * @returns {boolean}
   */
  function handleManagementEndpoint(req, res) {
    if (req.method === 'GET' && req.url === '/health') {
      const health = healthResponse();
      res.writeHead(health.status === 'healthy' ? 200 : 503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(health));
      return true;
    }
    if (req.method === 'GET' && req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(metrics.getMetrics()));
      return true;
    }
    if (req.method === 'GET' && req.url === '/reflect') {
      let reflection;
      try {
        reflection = reflectEndpoints();
      } catch (error) {
        if (error.code !== 'pricing_resolution_error') throw error;
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: {
          type: 'pricing_resolution_error',
          message: 'AI-credit pricing resolution failed; accounting could not be completed.',
        } }));
        return true;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reflection));
      return true;
    }
    if (req.url === '/select-model') {
      if (req.method !== 'POST') {
        writeJson(res, 405, {
          error: {
            type: 'method_not_allowed',
            message: 'Use POST /select-model',
          },
        }, { Allow: 'POST' });
        return true;
      }
      void handleSelectModel(req, res);
      return true;
    }
    return false;
  }

  return { healthResponse, reflectEndpoints, handleManagementEndpoint };
}

module.exports = { buildRoutingModelMetadata, createManagementHandlers };
