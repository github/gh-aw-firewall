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

test('bounds waiters globally and frees capacity when cancelled or reset', async () => {
  const controllers = Array.from({ length: 256 }, () => new AbortController());
  const waits = Array.from({ length: 256 }, (_, i) =>
    state.waitForProviderDiscovery(i % 2 ? 'openai' : 'anthropic', 5_000, controllers[i].signal));
  await expect(state.waitForProviderDiscovery('copilot', 5_000)).resolves.toBe('pending');

  for (const controller of controllers) controller.abort();
  await expect(Promise.all(waits)).resolves.toEqual(Array(256).fill('pending'));
  const next = state.waitForProviderDiscovery('copilot', 5_000);
  state.setProviderDiscoveryState('copilot', 'ready');
  await expect(next).resolves.toBe('ready');

  const afterReset = state.waitForProviderDiscovery('openai', 5_000);
  state.resetModelCacheState();
  await expect(afterReset).resolves.toBe('pending');
});

test('does not register an already aborted waiter', async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(state.waitForProviderDiscovery('anthropic', 5_000, controller.signal)).resolves.toBe('pending');
});
