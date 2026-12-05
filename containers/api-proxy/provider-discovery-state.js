'use strict';

const { replaceRuntimeModels, clearRuntimeModels } = require('./runtime-model-catalog');

const DEFAULT_DISCOVERY_WAIT_MS = 5_000;
const MAX_DISCOVERY_WAITERS = 256;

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
let discoveryWaiterCount = 0;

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
 * @param {AbortSignal} [signal]
 * @returns {Promise<'pending'|'ready'|'failed'>}
 */
function waitForProviderDiscovery(provider, timeoutMs = DEFAULT_DISCOVERY_WAIT_MS, signal) {
  const current = getProviderDiscoveryState(provider);
  if (current !== 'pending') return Promise.resolve(current);
  if (signal?.aborted || discoveryWaiterCount >= MAX_DISCOVERY_WAITERS ||
      typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.resolve(current);
  }

  return new Promise((resolve) => {
    const finish = (state) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const waiters = discoveryWaiters.get(provider);
      if (waiters && waiters.delete(finish)) {
        discoveryWaiterCount--;
        if (waiters.size === 0) discoveryWaiters.delete(provider);
      }
      resolve(state);
    };
    const onAbort = () => finish(getProviderDiscoveryState(provider));

    const timer = setTimeout(() => finish(getProviderDiscoveryState(provider)), timeoutMs);
    timer.unref?.();

    let waiters = discoveryWaiters.get(provider);
    if (!waiters) {
      waiters = new Set();
      discoveryWaiters.set(provider, waiters);
    }
    waiters.add(finish);
    discoveryWaiterCount++;
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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

function setModelFetchComplete(value) {
  modelFetchComplete = Boolean(value);
  if (modelFetchComplete) {
    for (const provider of [...discoveryWaiters.keys()]) {
      const state = getProviderDiscoveryState(provider);
      if (state !== 'pending') notifyDiscoveryWaiters(provider, state);
    }
  }
}

function isModelFetchComplete() {
  return modelFetchComplete;
}

function getModelCacheGeneration() {
  return modelCacheGeneration;
}

module.exports = {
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
};
