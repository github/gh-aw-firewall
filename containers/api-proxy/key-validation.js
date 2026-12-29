'use strict';

const { httpProbe } = require('./model-discovery');
const {
  getRuntimeModels,
  getRuntimeCatalogSnapshot,
} = require('./runtime-model-catalog');
const { fetchPaginatedModels } = require('./model-pagination');
const {
  cachedModels,
  providerDiscoveryStates,
  inFlightProviderDiscoveries,
  getModelCacheGeneration,
  getProviderDiscoveryState,
  setProviderDiscoveryState,
  publishProviderSnapshot,
  waitForProviderDiscovery,
  resetModelCacheState,
  setModelFetchComplete,
  isModelFetchComplete,
} = require('./provider-discovery-state');
const { logRequest } = require('./logging');
const { resolveModel } = require('./model-resolver');

/** @type {Record<string, { status: 'pending'|'valid'|'auth_rejected'|'network_error'|'inconclusive'|'skipped', message: string, code?: string }>} */
const keyValidationResults = {};
let keyValidationComplete = false;

let getRegisteredAdapters = () => [];
let getModelAliases = () => null;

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

function resetKeyValidationState() {
  for (const key of Object.keys(keyValidationResults)) {
    delete keyValidationResults[key];
  }
  keyValidationComplete = false;
}

function setKeyValidationComplete(value) {
  keyValidationComplete = Boolean(value);
}

function isKeyValidationComplete() {
  return keyValidationComplete;
}

function runProviderDiscovery(adapter, { mode }) {
  const provider = adapter.name;
  const existing = inFlightProviderDiscoveries.get(provider);
  if (existing) return existing;

  const generation = getModelCacheGeneration();
  const task = (async () => {
    let config;
    try {
      config = await adapter.getModelsFetchConfig?.();
    } catch (err) {
      if (generation !== getModelCacheGeneration()) return;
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
    if (generation !== getModelCacheGeneration()) return;
    if (!config) {
      if (providerDiscoveryStates[provider] === 'pending' ||
          (mode === 'startup' && providerDiscoveryStates[provider] !== 'ready')) {
        setProviderDiscoveryState(provider, 'failed');
      }
      return;
    }

    const result = await fetchPaginatedModels(provider, config, adapter);
    if (generation !== getModelCacheGeneration()) return;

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

async function validateApiKeys(adapters = [], providerChecks) {
  const mode = (process.env.AWF_VALIDATE_KEYS || 'warn').toLowerCase();
  if (mode === 'off') {
    logRequest('info', 'key_validation', { message: 'Key validation disabled (AWF_VALIDATE_KEYS=off)' });
    keyValidationComplete = true;
    return;
  }

  const TIMEOUT_MS = 10_000;
  let probeCount = 0;
  async function validateProvider(adapter) {
    let probe;
    try {
      probe = await adapter.getValidationProbe?.();
    } catch (err) {
      keyValidationResults[adapter.name] = validationPreparationFailure(err, adapter);
      logRequest('warn', 'key_validation', { provider: adapter.name, ...keyValidationResults[adapter.name] });
      return;
    }
    if (!probe) return;

    if (probe.skip) {
      keyValidationResults[adapter.name] = { status: 'skipped', message: probe.reason };
      logRequest('info', 'key_validation', { provider: adapter.name, ...keyValidationResults[adapter.name] });
      return;
    }

    probeCount++;
    await probeProvider(adapter.name, probe.url, probe.opts, TIMEOUT_MS, adapter);
  }

  const checks = adapters.map(adapter => {
    const check = validateProvider(adapter);
    providerChecks?.set(adapter.name, check);
    return check;
  });
  await Promise.allSettled(checks);
  if (probeCount === 0) {
    logRequest('info', 'key_validation', { message: 'No providers to validate' });
  }
  keyValidationComplete = true;
  return _summarizeValidationFailures(mode, adapters);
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
      return false;
    }
  } else if (Object.values(keyValidationResults).every(result => ['valid', 'skipped'].includes(result.status))) {
    logRequest('info', 'key_validation', { message: 'All configured API keys validated successfully' });
  }
}

async function fetchStartupModels(adapters = [], providerFetches) {
  for (const adapter of adapters) {
    if (providerDiscoveryStates[adapter.name] !== 'ready') {
      providerDiscoveryStates[adapter.name] = 'pending';
    }
  }

  const fetches = adapters.map(adapter => {
    const fetch = runProviderDiscovery(adapter, { mode: 'startup' });
    providerFetches?.set(adapter.name, fetch);
    return fetch;
  });

  await Promise.allSettled(fetches);
  setModelFetchComplete(true);
}

/**
 * Resolve a model ID for startup validation across all providers.
 *
 * Uses resolveModel for proper alias resolution — recursive, cycle-protected,
 * case-insensitive — so only genuine alias→model and direct matches are counted.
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
