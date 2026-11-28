'use strict';

const {
  fetchJson,
  httpProbe,
  extractModelIds,
  extractModelMetadata,
  parseModelsPage,
} = require('./model-discovery');
const {
  replaceRuntimeModels,
  clearRuntimeModels,
  getRuntimeModels,
  getRuntimeCatalogSnapshot,
} = require('./runtime-model-catalog');
const { logRequest } = require('./logging');
const { resolveModel } = require('./model-resolver');
const { getReasoningScope } = require('./model-reasoning');

const MODELS_PAGE_TIMEOUT_MS = 10_000;
const MODELS_MAX_PAGES = 10;
const MODELS_MAX_DURATION_MS = 15_000;
const DEFAULT_DISCOVERY_WAIT_MS = 5_000;

/** @type {Record<string, string[]|null>} */
const cachedModels = {};
/** @type {Record<string, 'pending'|'ready'|'failed'>} */
const providerDiscoveryStates = Object.create(null);
/** @type {Map<string, Set<(state: 'pending'|'ready'|'failed') => void>>} */
const discoveryWaiters = new Map();
/** @type {Map<string, Promise<void>>} */
const inFlightProviderDiscoveries = new Map();
let modelCacheGeneration = 0;
let modelFetchComplete = false;

/** @type {Record<string, { status: 'pending'|'valid'|'auth_rejected'|'network_error'|'inconclusive'|'skipped', message: string, code?: string }>} */
const keyValidationResults = {};
let keyValidationComplete = false;

let getRegisteredAdapters = () => [];
let getModelAliases = () => null;

function getModelMetadataScope(provider, url) {
  try {
    const target = new URL(url);
    return getReasoningScope(provider, target.host, target.protocol.slice(0, -1));
  } catch {
    return undefined;
  }
}

const brokerFailures = Object.freeze({
  ERR_TOKEN_BROKER_CONFIGURATION: ['inconclusive', 'Token broker configuration is invalid. Check the broker configuration.'],
  ERR_TOKEN_BROKER_OIDC: ['inconclusive', 'Token broker identity acquisition failed. Check Actions OIDC permissions and availability.'],
  ERR_TOKEN_BROKER_UNAUTHORIZED: ['auth_rejected', 'Token broker authorization failed. Check broker authorization policy and workflow identity.'],
  ERR_TOKEN_BROKER_UNSUPPORTED: ['inconclusive', 'Token broker capability is unsupported. Check broker compatibility.'],
  ERR_TOKEN_BROKER_UNAVAILABLE: ['network_error', 'Token broker is unavailable. Check broker connectivity and retry.'],
  ERR_TOKEN_BROKER_MALFORMED_RESPONSE: ['inconclusive', 'Token broker response is invalid. Check the broker response contract.'],
});

function validationPreparationFailure(err, adapter) {
  let code = err?.brokerErrorCode || err?.code;
  if (adapter.renewableAuth && !(typeof code === 'string' && Object.hasOwn(brokerFailures, code))) {
    code = 'ERR_TOKEN_BROKER_UNAVAILABLE';
  }
  if (typeof code === 'string' && Object.hasOwn(brokerFailures, code)) {
    const [status, message] = brokerFailures[code];
    return { status, message, code };
  }
  return { status: 'auth_rejected', message: 'Provider authentication unavailable' };
}

function configureKeyValidation(options = {}) {
  if (typeof options.getRegisteredAdapters === 'function') getRegisteredAdapters = options.getRegisteredAdapters;
  if (typeof options.getModelAliases === 'function') getModelAliases = options.getModelAliases;
}

function notifyDiscoveryWaiters(provider, state) {
  const waiters = discoveryWaiters.get(provider);
  if (!waiters || waiters.size === 0) return;
  for (const finish of [...waiters]) {
    finish(state);
  }
}

function getProviderDiscoveryState(provider) {
  if (typeof provider !== 'string' || provider.length === 0) return 'failed';
  if (Object.hasOwn(providerDiscoveryStates, provider)) {
    return providerDiscoveryStates[provider];
  }
  return modelFetchComplete ? 'failed' : 'pending';
}

function setProviderDiscoveryState(provider, state) {
  providerDiscoveryStates[provider] = state;
  if (state !== 'pending') {
    notifyDiscoveryWaiters(provider, state);
  }
}

function publishProviderSnapshot(provider, cacheKey, models, metadata) {
  cachedModels[cacheKey] = models;
  replaceRuntimeModels(provider, metadata);
  setProviderDiscoveryState(provider, 'ready');
}

/**
 * Wait up to `timeoutMs` for `provider` discovery to transition out of `pending`.
 * Never triggers a new upstream fetch; resolves immediately if already `ready`
 * or `failed`, or as soon as `provider` transitions to `ready` or `failed`.
 *
 * @param {string} provider
 * @param {number} [timeoutMs]
 * @returns {Promise<'pending'|'ready'|'failed'>}
 */
function waitForProviderDiscovery(provider, timeoutMs = DEFAULT_DISCOVERY_WAIT_MS) {
  const current = getProviderDiscoveryState(provider);
  if (current !== 'pending') return Promise.resolve(current);
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve(current);
  }

  return new Promise((resolve) => {
    const finish = (state) => {
      clearTimeout(timer);
      const waiters = discoveryWaiters.get(provider);
      if (waiters) {
        waiters.delete(finish);
        if (waiters.size === 0) discoveryWaiters.delete(provider);
      }
      resolve(state);
    };

    const timer = setTimeout(() => finish(getProviderDiscoveryState(provider)), timeoutMs);
    timer.unref?.();

    let waiters = discoveryWaiters.get(provider);
    if (!waiters) {
      waiters = new Set();
      discoveryWaiters.set(provider, waiters);
    }
    waiters.add(finish);
  });
}

async function fetchPaginatedModels(provider, config, adapter) {
  const startedAt = performance.now();
  const seenCursors = new Set();
  const entries = [];
  let listKey = null;
  let nextUrl = config.url;

  for (let page = 1; page <= MODELS_MAX_PAGES; page++) {
    const remainingMs = MODELS_MAX_DURATION_MS - (performance.now() - startedAt);
    if (remainingMs <= 0) {
      return { ok: false, reason: 'time_budget_exceeded', pagesFetched: page - 1 };
    }
    const timeoutMs = Math.max(1, Math.floor(Math.min(MODELS_PAGE_TIMEOUT_MS, remainingMs)));

    let json;
    try {
      json = await fetchJson(nextUrl, config.opts, timeoutMs);
    } catch (err) {
      return {
        ok: false,
        reason: 'fetch_error',
        pagesFetched: page - 1,
        error: adapter?.renewableAuth
          ? 'Copilot token broker model fetch unavailable'
          : String(err && err.message ? err.message : err),
      };
    }

    // A null model response carries no status, so it cannot revoke accepted auth.
    if (adapter?.renewableAuth && json !== null && json !== undefined) {
      adapter.recordAuthReadiness?.(true);
    }

    if (performance.now() - startedAt > MODELS_MAX_DURATION_MS) {
      return { ok: false, reason: 'time_budget_exceeded', pagesFetched: page - 1 };
    }

    const parsed = parseModelsPage(json, listKey);
    if (!parsed) {
      return {
        ok: false,
        reason: json === null || json === undefined ? 'fetch_failed' : 'invalid_response',
        pagesFetched: page - 1,
      };
    }

    listKey = parsed.listKey;
    entries.push(...parsed.entries);

    if (!parsed.hasMore) {
      const merged = { [listKey]: entries };
      return {
        ok: true,
        models: extractModelIds(merged),
        metadata: extractModelMetadata(provider, merged, {
          format: config.modelMetadataFormat,
          apiVersion: config.apiVersion,
          scope: getModelMetadataScope(provider, config.url),
        }),
        pagesFetched: page,
      };
    }

    if (!parsed.cursor) {
      return { ok: false, reason: 'missing_pagination_cursor', pagesFetched: page };
    }
    if (seenCursors.has(parsed.cursor)) {
      return { ok: false, reason: 'duplicate_pagination_cursor', pagesFetched: page };
    }
    if (page === MODELS_MAX_PAGES) break;

    seenCursors.add(parsed.cursor);
    try {
      const pageUrl = new URL(config.url);
      pageUrl.searchParams.set(parsed.cursorParam, parsed.cursor);
      nextUrl = pageUrl.toString();
    } catch {
      return { ok: false, reason: 'invalid_pagination_url', pagesFetched: page };
    }
  }

  return { ok: false, reason: 'page_limit_exceeded', pagesFetched: MODELS_MAX_PAGES };
}

function resetModelCacheState() {
  modelCacheGeneration += 1;
  inFlightProviderDiscoveries.clear();
  for (const key of Object.keys(cachedModels)) {
    delete cachedModels[key];
  }
  for (const key of Object.keys(providerDiscoveryStates)) {
    delete providerDiscoveryStates[key];
  }
  clearRuntimeModels();
  modelFetchComplete = false;
  for (const provider of [...discoveryWaiters.keys()]) {
    notifyDiscoveryWaiters(provider, 'pending');
  }
  discoveryWaiters.clear();
}

function resetKeyValidationState() {
  for (const key of Object.keys(keyValidationResults)) {
    delete keyValidationResults[key];
  }
  keyValidationComplete = false;
}

function setModelFetchComplete(value) {
  modelFetchComplete = Boolean(value);
  if (modelFetchComplete) {
    for (const provider of [...discoveryWaiters.keys()]) {
      const state = getProviderDiscoveryState(provider);
      if (state !== 'pending') notifyDiscoveryWaiters(provider, state);
    }
  }
}

function setKeyValidationComplete(value) {
  keyValidationComplete = Boolean(value);
}

function isModelFetchComplete() {
  return modelFetchComplete;
}

function isKeyValidationComplete() {
  return keyValidationComplete;
}

function runProviderDiscovery(adapter, { mode }) {
  const provider = adapter.name;
  const existing = inFlightProviderDiscoveries.get(provider);
  if (existing) return existing;

  const generation = modelCacheGeneration;
  const task = (async () => {
    let config;
    try {
      config = await adapter.getModelsFetchConfig?.();
    } catch (err) {
      if (generation !== modelCacheGeneration) return;
      if (mode === 'refresh') {
        logRequest('warn', 'model_cache_refresh_failed', {
          provider,
          error: adapter?.renewableAuth ? 'Copilot token broker model refresh unavailable'
            : String(err && err.message ? err.message : err),
        });
      }
      if (providerDiscoveryStates[provider] !== 'ready') {
        if (mode === 'startup') cachedModels[provider] = null;
        setProviderDiscoveryState(provider, 'failed');
      }
      return;
    }
    if (generation !== modelCacheGeneration) return;
    if (!config) {
      if (providerDiscoveryStates[provider] === 'pending' ||
          (mode === 'startup' && providerDiscoveryStates[provider] !== 'ready')) {
        setProviderDiscoveryState(provider, 'failed');
      }
      return;
    }

    const result = await fetchPaginatedModels(provider, config, adapter);
    if (generation !== modelCacheGeneration) return;

    if (result.ok) {
      publishProviderSnapshot(provider, config.cacheKey, result.models, result.metadata);
      if (mode === 'refresh') {
        logRequest('debug', 'model_cache_refresh', {
          provider,
          cache_key: config.cacheKey,
          models_count: result.models.length,
          pages_fetched: result.pagesFetched,
        });
      }
      return;
    }

    const wasReady = providerDiscoveryStates[provider] === 'ready';
    if (!wasReady) {
      if (cachedModels[config.cacheKey] === undefined) {
        cachedModels[config.cacheKey] = null;
      }
      setProviderDiscoveryState(provider, 'failed');
    }
    if (mode === 'refresh' || wasReady) {
      logRequest('warn', 'model_cache_refresh_failed', {
        provider,
        reason: result.reason,
        pages_fetched: result.pagesFetched,
        ...(result.error ? { error: result.error } : {}),
      });
    }
  })().finally(() => {
    if (inFlightProviderDiscoveries.get(provider) === task) {
      inFlightProviderDiscoveries.delete(provider);
    }
  });

  inFlightProviderDiscoveries.set(provider, task);
  return task;
}

async function refreshProviderModelsForResolution(provider) {
  const adapter = getRegisteredAdapters().find(a => a.name === provider);
  if (!adapter) return;
  await runProviderDiscovery(adapter, { mode: 'refresh' });
}

async function probeProvider(provider, url, opts, timeoutMs, adapter) {
  keyValidationResults[provider] = { status: 'pending', message: 'Validating...' };
  try {
    const status = await httpProbe(url, opts, timeoutMs);
    if (adapter?.renewableAuth) {
      if ((status >= 200 && status < 300) || status === 400) adapter.recordAuthReadiness?.(true);
      else if (status === 401 || status === 403) adapter.recordAuthReadiness?.(false);
    }

    if (status >= 200 && status < 300) {
      keyValidationResults[provider] = { status: 'valid', message: `HTTP ${status}` };
      logRequest('info', 'key_validation', { provider, status: 'valid', httpStatus: status });
    } else if (status === 401 || status === 403) {
      keyValidationResults[provider] = { status: 'auth_rejected', message: `HTTP ${status} — token expired or invalid` };
      logRequest('warn', 'key_validation', { provider, status: 'auth_rejected', httpStatus: status });
    } else if (status === 400) {
      keyValidationResults[provider] = { status: 'valid', message: `HTTP ${status} (auth accepted, probe body rejected)` };
      logRequest('info', 'key_validation', { provider, status: 'valid', httpStatus: status, note: 'probe body rejected but auth accepted' });
    } else {
      keyValidationResults[provider] = { status: 'inconclusive', message: `HTTP ${status}` };
      logRequest('warn', 'key_validation', { provider, status: 'inconclusive', httpStatus: status });
    }
  } catch (err) {
    const message = adapter?.renewableAuth ? 'Copilot token broker startup validation unavailable'
      : (err && err.message ? err.message : String(err));
    keyValidationResults[provider] = { status: 'network_error', message };
    logRequest('warn', 'key_validation', { provider, status: 'network_error', error: message });
  }
}

async function validateApiKeys(adapters = []) {
  const mode = (process.env.AWF_VALIDATE_KEYS || 'warn').toLowerCase();
  if (mode === 'off') {
    logRequest('info', 'key_validation', { message: 'Key validation disabled (AWF_VALIDATE_KEYS=off)' });
    keyValidationComplete = true;
    return;
  }

  const TIMEOUT_MS = 10_000;
  const probes = [];

  for (const adapter of adapters) {
    let probe;
    try {
      probe = await adapter.getValidationProbe?.();
    } catch (err) {
      keyValidationResults[adapter.name] = validationPreparationFailure(err, adapter);
      logRequest('warn', 'key_validation', { provider: adapter.name, ...keyValidationResults[adapter.name] });
      continue;
    }
    if (!probe) continue;

    if (probe.skip) {
      keyValidationResults[adapter.name] = { status: 'skipped', message: probe.reason };
      logRequest('info', 'key_validation', { provider: adapter.name, ...keyValidationResults[adapter.name] });
      continue;
    }

    probes.push(probeProvider(adapter.name, probe.url, probe.opts, TIMEOUT_MS, adapter));
  }

  if (probes.length === 0) {
    logRequest('info', 'key_validation', { message: 'No providers to validate' });
    keyValidationComplete = true;
    _summarizeValidationFailures(mode, adapters);
    return;
  }

  await Promise.allSettled(probes);
  keyValidationComplete = true;
  _summarizeValidationFailures(mode, adapters);
}

function _summarizeValidationFailures(mode, adapters) {
  const failures = Object.entries(keyValidationResults)
    .filter(([, r]) => r.status === 'auth_rejected');

  if (failures.length > 0) {
    for (const [provider, result] of failures) {
      const broker = adapters.some(adapter => adapter.name === provider && adapter.renewableAuth)
        || Object.hasOwn(brokerFailures, result.code || '');
      logRequest('error', 'key_validation_failed', {
        provider,
        message: broker
          ? `${provider.toUpperCase()} token broker validation failed — ${result.message}. Check broker authorization policy, workflow identity and Copilot access.`
          : `${provider.toUpperCase()} API key validation failed — ${result.message}. Rotate the secret and re-run.`,
      });
    }
    if (mode === 'strict') {
      logRequest('error', 'key_validation_strict_exit', {
        message: `AWF_VALIDATE_KEYS=strict: exiting due to ${failures.length} auth failure(s)`,
        providers: failures.map(([p]) => p),
      });
      process.exit(1);
    }
  } else if (Object.values(keyValidationResults).every(result => ['valid', 'skipped'].includes(result.status))) {
    logRequest('info', 'key_validation', { message: 'All configured API keys validated successfully' });
  }
}

async function fetchStartupModels(adapters = []) {
  for (const adapter of adapters) {
    if (providerDiscoveryStates[adapter.name] !== 'ready') {
      providerDiscoveryStates[adapter.name] = 'pending';
    }
  }

  const fetches = adapters.map(adapter => runProviderDiscovery(adapter, { mode: 'startup' }));

  await Promise.allSettled(fetches);
  setModelFetchComplete(true);
}

/**
 * Resolve a model ID for startup validation across all providers.
 *
 * Uses resolveModel for proper alias resolution — recursive, cycle-protected,
 * case-insensitive. Middle-power fallback is intentionally disabled so only
 * genuine alias→model and direct matches are counted.
 *
 * @param {string} requestedModel
 * @param {{ models: Record<string, string[]|{patterns: string[], fallback?: boolean}> }|null} modelAliases
 * @param {Record<string, string[]|null>} models
 * @returns {{ provider: string, resolvedModel: string, log: string[] } | null}
 */
function _resolveModelForValidation(requestedModel, modelAliases, models) {
  const aliases = modelAliases ? modelAliases.models : {};
  const noFallback = { enabled: false };
  for (const provider of Object.keys(models)) {
    const result = resolveModel(requestedModel, aliases, models, provider, [], noFallback);
    if (result) {
      return { provider, resolvedModel: result.resolvedModel, log: result.log };
    }
  }
  return null;
}

function validateRequestedModel() {
  const requestedModel = (process.env.AWF_REQUESTED_MODEL || '').trim();
  if (!requestedModel) return;

  const allModels = [];
  for (const models of Object.values(cachedModels)) {
    if (Array.isArray(models)) allModels.push(...models);
  }

  if (allModels.length === 0) {
    logRequest('warn', 'model_validation_skipped', {
      requested_model: requestedModel,
      message: 'Cannot validate requested model — no model lists available from providers',
    });
    return;
  }

  const modelAliases = getModelAliases();
  const resolution = _resolveModelForValidation(requestedModel, modelAliases, cachedModels);

  if (!resolution) {
    const availableModels = allModels.slice(0, 20).join(', ');
    const truncated = allModels.length > 20 ? ` (and ${allModels.length - 20} more)` : '';
    logRequest('error', 'model_unavailable_at_startup', {
      requested_model: requestedModel,
      available_count: allModels.length,
      message: `Requested model '${requestedModel}' is not available in any configured provider's model list. ` +
        `This typically means the model is retired, restricted, or misspelled. ` +
        `Available models: ${availableModels}${truncated}`,
    });
  } else {
    for (const line of resolution.log) {
      logRequest('debug', 'model_validation_step', { message: line, provider: resolution.provider });
    }
    // An explicit provider model takes precedence over a matching alias key.
    const requestedKey = requestedModel.toLowerCase();
    const resolvedVia = resolution.resolvedModel.toLowerCase() !== requestedKey ? 'alias' : 'direct';
    logRequest('info', 'model_validation', {
      requested_model: requestedModel,
      resolved_via: resolvedVia,
      message: `Requested model '${requestedModel}' is available`,
    });
  }
}

/** @internal Exposed for unit tests only. */
const testHelpers = { _resolveModelForValidation };

module.exports = {
  keyValidationResults,
  cachedModels,
  getProviderDiscoveryState,
  waitForProviderDiscovery,
  getRuntimeModels,
  getRuntimeCatalogSnapshot,
  configureKeyValidation,
  resetKeyValidationState,
  resetModelCacheState,
  isKeyValidationComplete,
  isModelFetchComplete,
  setKeyValidationComplete,
  setModelFetchComplete,
  refreshProviderModelsForResolution,
  probeProvider,
  validateApiKeys,
  fetchStartupModels,
  validateRequestedModel,
  testHelpers,
};
