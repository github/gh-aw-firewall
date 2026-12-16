'use strict';

/**
 * AWF API Proxy — Management Endpoint Handlers
 *
 * Responsibilities:
 *   1. /health — aggregate health and key-validation status
 *   2. /metrics — raw metrics snapshot
 *   3. /reflect — list all proxy endpoints with their models cache
 *   4. POST /select-model — bounded, read-only tier-fallback model selection
 *   5. POST /baseline-pricing — register a comparison model before inference
 *
 * All functions are returned by createManagementHandlers(), which accepts
 * getter callbacks for the shared server state (adapters, models cache, etc.)
 * so that this module has zero direct dependency on server.js module-level state.
 */

const metrics = require('./metrics');
const { createHealthResponse } = require('./management/health');
const { buildRoutingModelMetadata, createReflectEndpoints } = require('./management/reflection');
const { createSelectModelHandler, writeJson } = require('./management/select-model-handler');
const { createBaselinePricing } = require('./management/baseline-pricing');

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
 * @param {ManagementDeps} deps
 * @returns {{ healthResponse: Function, reflectEndpoints: Function, handleManagementEndpoint: Function, captureBaseline: Function }}
 */
function createManagementHandlers(deps) {
  const {
    getAdapters,
    getCachedModels,
    getRuntimeModelMetadata = () => ({}),
    getRoutingModelMetadata,
    modelPolicy = null,
  } = deps;
  const getPrivateRoutingModelMetadata = getRoutingModelMetadata || getRuntimeModelMetadata;
  const baseline = createBaselinePricing(deps);
  const selectorRouterClient = typeof deps.routerClient?.route === 'function' ? deps.routerClient : null;
  const healthResponse = createHealthResponse({
    getAdapters,
    getKeyValidationState: deps.getKeyValidationState,
    getLimiter: deps.getLimiter,
    httpsProxy: deps.httpsProxy,
    isModelFetchComplete: deps.isModelFetchComplete,
    modelBudgetEnabled: deps.modelBudgetEnabled,
  });
  const reflectEndpoints = createReflectEndpoints({
    getAdapters,
    getCachedModels,
    getRuntimeModelMetadata,
    getRoutingModelMetadata: getPrivateRoutingModelMetadata,
    modelPolicy,
    getModelAliases: deps.getModelAliases,
    getRoutingEndpointScope: deps.getRoutingEndpointScope,
    isModelFetchComplete: deps.isModelFetchComplete,
    getModelFallback: deps.getModelFallback,
    getEffectiveModelFallback: deps.getEffectiveModelFallback,
    getAiCreditsUsage: deps.getAiCreditsUsage,
    getTimeoutSteeringUsage: deps.getTimeoutSteeringUsage,
    getMaxRunsUsage: deps.getMaxRunsUsage,
    getMaxCacheMissesUsage: deps.getMaxCacheMissesUsage,
    getPermissionDeniedUsage: deps.getPermissionDeniedUsage,
    getRoutingState: deps.getRoutingState,
    routerBacked: selectorRouterClient !== null,
    diagnosticsContext: deps.diagnosticsContext,
    getRecentModelDecisions: deps.getRecentModelDecisions,
  });
  const handleSelectModel = createSelectModelHandler({
    getAdapters,
    getCachedModels,
    getRoutingModelMetadata: getPrivateRoutingModelMetadata,
    modelPolicy,
    getProviderDiscoveryState: deps.getProviderDiscoveryState,
    waitForProviderDiscovery: deps.waitForProviderDiscovery,
    waitForPricingCatalogue: deps.waitForPricingCatalogue,
    selectModelDiscoveryWaitMs: deps.selectModelDiscoveryWaitMs,
    selectModelBodyReadTimeoutMs: deps.selectModelBodyReadTimeoutMs,
    selectModelMaxBodyBytes: deps.selectModelMaxBodyBytes,
    routerClient: selectorRouterClient,
    selectModelRouterTimeoutMs: deps.selectModelRouterTimeoutMs,
    getSubagentClassification: deps.getSubagentClassification,
    recordSubagentSelection: deps.recordSubagentSelection,
    codingTiers: deps.codingTiers,
    eligibilityStore: deps.eligibilityStore,
  });

  /**
   * Handle management endpoints on port 10000.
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
    if (req.url === '/select-model' || req.url === '/baseline-pricing') {
      if (req.method !== 'POST') {
        writeJson(res, 405, {
          error: {
            type: 'method_not_allowed',
            message: `Use POST ${req.url}`,
          },
        }, { Allow: 'POST' });
        return true;
      }
      const handle = req.url === '/select-model' ? handleSelectModel : baseline.handle;
      void handle(req, res);
      return true;
    }
    return false;
  }

  return { healthResponse, reflectEndpoints, handleManagementEndpoint, captureBaseline: baseline.capture };
}

module.exports = { buildRoutingModelMetadata, createManagementHandlers };
