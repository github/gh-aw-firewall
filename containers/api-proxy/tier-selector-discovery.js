'use strict';

const { getReasoningScope } = require('./model-reasoning');
const { buildNormalizedCatalogueSnapshot } = require('./routing-catalogue');

const SELECT_MODEL_DISCOVERY_WAIT_MS = 5_000;
const snapshotCache = new WeakMap();

function getCachedNormalizedSnapshot({ provider, discoveredModels, runtimeModels, scope }) {
  const scopeKey = JSON.stringify(scope || null);
  const cached = snapshotCache.get(discoveredModels);
  if (
    cached &&
    cached.provider === provider &&
    cached.runtimeModels === runtimeModels &&
    cached.scopeKey === scopeKey
  ) {
    return cached.snapshot;
  }
  const snapshot = buildNormalizedCatalogueSnapshot({
    provider,
    discoveredModels,
    runtimeModels,
    scope,
  });
  snapshotCache.set(discoveredModels, { provider, runtimeModels, scopeKey, snapshot });
  return snapshot;
}

async function discoverSelectorCatalogue(provider, adapter, {
  getCachedModels,
  getRoutingModelMetadata = () => ({}),
  getProviderDiscoveryState,
  waitForProviderDiscovery,
  waitForPricingCatalogue,
  discoveryWaitMs = SELECT_MODEL_DISCOVERY_WAIT_MS,
  signal,
}) {
  let discoveryState = getProviderDiscoveryState(provider);
  if (discoveryState === 'pending') {
    discoveryState = await waitForProviderDiscovery(provider, discoveryWaitMs);
  }
  if (discoveryState !== 'ready') {
    return Object.freeze({
      status: 'catalog_unavailable',
      provider,
      discovery_state: discoveryState,
    });
  }

  if (typeof waitForPricingCatalogue === 'function') {
    await waitForPricingCatalogue();
  }
  if (signal?.aborted) return null;

  const info = adapter.getReflectionInfo?.();
  const cacheKey = info && info.models_cache_key !== undefined && info.models_cache_key !== null
    ? info.models_cache_key
    : provider;
  const cached = getCachedModels() || {};
  const discoveredModels = cached[cacheKey];
  if (!Array.isArray(discoveredModels)) {
    return Object.freeze({
      status: 'catalog_unavailable',
      provider,
      discovery_state: 'failed',
    });
  }

  const runtimeMetadata = getRoutingModelMetadata() || {};
  const runtimeModels = Array.isArray(runtimeMetadata[provider]) ? runtimeMetadata[provider] : [];
  const scope = getReasoningScope(
    provider,
    adapter.getTargetHost?.(),
    adapter.getTargetScheme?.(),
  );
  const catalogue = getCachedNormalizedSnapshot({
    provider,
    discoveredModels,
    runtimeModels,
    scope,
  });
  return { status: 'ready', catalogue, scope };
}

module.exports = { SELECT_MODEL_DISCOVERY_WAIT_MS, discoverSelectorCatalogue };
