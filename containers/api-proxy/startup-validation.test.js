'use strict';

const { createListenerReadyGate } = require('./startup-validation');

const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
}

function setup(overrides = {}) {
  const options = {
    adaptersToStart: [{ participatesInValidation: true }, { participatesInValidation: true }],
    oidcInitPromises: [],
    validateApiKeys: jest.fn().mockResolvedValue(undefined),
    fetchStartupModels: jest.fn().mockResolvedValue(undefined),
    writeModelsJson: jest.fn(),
    validateRequestedModel: jest.fn(),
    setKeyValidationComplete: jest.fn(),
    setModelFetchComplete: jest.fn(),
    logRequest: jest.fn(),
    routing: { start: jest.fn().mockResolvedValue(undefined) },
    ...overrides,
  };
  return { options, ready: createListenerReadyGate(options) };
}

test('waits for listeners and OIDC, then starts routing only after validation and model discovery', async () => {
  const oidc = deferred();
  const validation = deferred();
  const models = deferred();
  const { options, ready } = setup({
    oidcInitPromises: [oidc.promise],
    validateApiKeys: jest.fn(() => validation.promise),
    fetchStartupModels: jest.fn(() => models.promise),
  });

  ready();
  await flush();
  expect(options.validateApiKeys).not.toHaveBeenCalled();
  ready();
  await flush();
  expect(options.validateApiKeys).not.toHaveBeenCalled();
  oidc.resolve();
  await flush();
  expect(options.validateApiKeys).toHaveBeenCalledWith(options.adaptersToStart, expect.any(Map));
  expect(options.fetchStartupModels).toHaveBeenCalledWith(options.adaptersToStart, expect.any(Map));
  models.resolve();
  await flush();
  expect(options.writeModelsJson).toHaveBeenCalledTimes(1);
  expect(options.validateRequestedModel).toHaveBeenCalledTimes(1);
  expect(options.routing.start).not.toHaveBeenCalled();
  validation.resolve();
  await flush();
  expect(options.routing.start).toHaveBeenCalledTimes(1);

  options.routing.start.mock.calls[0][0].onModelListReloaded();
  expect(options.writeModelsJson).toHaveBeenCalledTimes(2);
  expect(options.validateRequestedModel).toHaveBeenCalledTimes(2);
});

test('marks failed validation and model discovery complete and logs routing failures', async () => {
  const { options, ready } = setup({
    validateApiKeys: jest.fn().mockRejectedValue(new Error('invalid key')),
    fetchStartupModels: jest.fn().mockRejectedValue(new Error('fetch failed')),
    routing: { start: jest.fn().mockRejectedValue(new Error('routing failed')) },
  });

  test('drains both reporting tasks and prevents late routing during shutdown', async () => {
    const validation = deferred();
    const models = deferred();
    const { options, ready } = setup({
      validateApiKeys: jest.fn(() => validation.promise),
      fetchStartupModels: jest.fn(() => models.promise),
    });
    ready();
    ready();
    await flush();
    ready.stop();
    let drained = false;
    const drain = ready.drain().then(() => { drained = true; });
    ready.writeIncomplete();
    expect(options.writeModelsJson).toHaveBeenCalledWith(undefined, { startupIncomplete: true });
    validation.resolve();
    await flush();
    expect(drained).toBe(false);
    models.resolve();
    await drain;
    expect(options.validateRequestedModel).toHaveBeenCalledTimes(1);
    expect(options.routing.start).not.toHaveBeenCalled();
    ready.writeIncomplete();
    expect(options.writeModelsJson).toHaveBeenCalledTimes(2);
  });

  test('passes pricing readiness to routing', async () => {
    const pricing = deferred();
    const { options, ready } = setup({ catalogueReady: pricing.promise });
    ready();
    ready();
    await flush();
    expect(options.routing.start).toHaveBeenCalledWith(expect.objectContaining({ catalogueReady: pricing.promise }));
    pricing.resolve();
  });
  ready();
  ready();
  await flush();
  expect(options.setKeyValidationComplete).toHaveBeenCalledWith(true);
  expect(options.setModelFetchComplete).toHaveBeenCalledWith(true);
  expect(options.writeModelsJson).toHaveBeenCalledTimes(1);
  expect(options.validateRequestedModel).not.toHaveBeenCalled();
  expect(options.routing.start).toHaveBeenCalledTimes(1);
  expect(options.logRequest).toHaveBeenCalledWith('error', 'model_routing_bootstrap_error', expect.any(Object));
});
