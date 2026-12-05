'use strict';

const state = require('./provider-discovery-state');
const validation = require('./key-validation');
const { getRuntimeModels } = require('./runtime-model-catalog');

afterEach(() => state.resetModelCacheState());

test('publishes a snapshot before notifying waiters and shares state with key validation', async () => {
  const waiting = state.waitForProviderDiscovery('anthropic', 5_000);
  const metadata = [{ id: 'claude-test' }];
  state.publishProviderSnapshot('anthropic', 'anthropic', ['claude-test'], metadata);

  await expect(waiting).resolves.toBe('ready');
  expect(validation.cachedModels).toBe(state.cachedModels);
  expect(validation.cachedModels.anthropic).toEqual(['claude-test']);
  expect(getRuntimeModels('anthropic')).toEqual(metadata);
  expect(validation.getProviderDiscoveryState('anthropic')).toBe('ready');
});

test('reset preserves cache identity, invalidates the generation and settles waiters', async () => {
  const cache = validation.cachedModels;
  const generation = state.getModelCacheGeneration();
  const waiting = state.waitForProviderDiscovery('anthropic', 5_000);
  state.resetModelCacheState();

  await expect(waiting).resolves.toBe('pending');
  expect(state.getModelCacheGeneration()).toBe(generation + 1);
  expect(validation.cachedModels).toBe(cache);
  expect(cache).toEqual({});
  expect(validation.isModelFetchComplete()).toBe(false);
});
