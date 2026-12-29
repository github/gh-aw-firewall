'use strict';

jest.mock('./model-discovery', () => ({
  ...jest.requireActual('./model-discovery'),
  fetchJson: jest.fn(),
  httpProbe: jest.fn(),
}));
jest.mock('./logging', () => ({ logRequest: jest.fn() }));
jest.mock('timers/promises', () => ({
  ...jest.requireActual('timers/promises'),
  setTimeout: jest.fn(jest.requireActual('timers/promises').setTimeout),
}));

const { setTimeout: delay } = require('timers/promises');
const discovery = require('./model-discovery');
const { logRequest } = require('./logging');
const validation = require('./key-validation');
const { createCopilotAdapter } = require('./providers/copilot');
const { createCopilotTokenBrokerAdapter } = require('./providers/copilot-token-broker');
const { getRuntimeModels } = require('./runtime-model-catalog');
const { getRequestReasoning } = require('./model-reasoning');
const { createProductionRoutingController, createProductionRoutingSession } = require('./routing-runtime');
const { createListenerReadyGate } = require('./startup-validation');

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function renewableAdapter() {
  return createCopilotTokenBrokerAdapter({}, {
    createTokenBrokerProvider: () => ({
      getToken: async () => 'renewable-test-credential',
      shutdown() {},
    }),
  });
}

describe('startup key validation', () => {
  const originalMode = process.env.AWF_VALIDATE_KEYS;
  let exit;

  beforeEach(() => {
    jest.clearAllMocks();
    discovery.httpProbe.mockReset();
    discovery.fetchJson.mockReset();
    validation.resetKeyValidationState();
    validation.resetModelCacheState();
    process.env.AWF_VALIDATE_KEYS = 'strict';
    exit = jest.spyOn(process, 'exit').mockImplementation(() => {});
  });

  afterEach(() => {
    exit.mockRestore();
    if (originalMode === undefined) delete process.env.AWF_VALIDATE_KEYS;
    else process.env.AWF_VALIDATE_KEYS = originalMode;
  });

  test.each([
    ['warn', 'validation'],
    ['warn', 'discovery'],
    ['strict', 'discovery'],
    ['strict', 'discovery', true],
  ])('%s routing waits for Anthropic %s while OpenAI is pending', async (mode, last, strictSuccess = false) => {
    process.env.AWF_VALIDATE_KEYS = mode;
    const fs = require('fs');
    const outputDir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'awf-startup-'));
    const flush = () => new Promise(resolve => setImmediate(resolve));
    const checks = { anthropic: deferred(), openai: deferred() };
    const models = { anthropic: deferred(), openai: deferred() };
    const adaptersToStart = ['openai', 'anthropic'].map(name => ({
      name, participatesInValidation: true, isEnabled: () => true,
      getTargetHost: () => `api.${name}.com`,
      getValidationProbe: () => ({ url: name }),
      getModelsFetchConfig: () => ({ url: `https://api.${name}.com/v1/models`, cacheKey: name, opts: {} }),
    }));
    discovery.httpProbe.mockImplementation(name => checks[name].promise);
    discovery.fetchJson.mockImplementation(url => models[new URL(url).hostname.split('.')[1]].promise);
    const run = jest.fn(async () => ({ ok: true, selection: { provider: 'anthropic' } }));
    const routing = createProductionRoutingSession({
      rawConfig: JSON.stringify({
        provider: 'anthropic', objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/run/awf-routing/input/conversation.json' },
      }),
      outputDir, getAdapter: provider => adaptersToStart.find(a => a.name === provider),
      createController: () => ({ run }),
    });
    const writeModelsJson = jest.fn();
    const validateRequestedModel = jest.fn();
    const ready = createListenerReadyGate({
      ...validation, adaptersToStart, oidcInitPromises: [], routing, logRequest,
      writeModelsJson, validateRequestedModel,
    });
    try {
      ready();
      ready();
      const catalogue = { data: [{ id: 'claude-sonnet-4-6' }], has_more: false };
      if (last === 'validation') models.anthropic.resolve(catalogue);
      else checks.anthropic.resolve(200);
      await flush();
      expect(run).not.toHaveBeenCalled();
      checks.anthropic.resolve(200);
      models.anthropic.resolve(catalogue);
      if (strictSuccess) checks.openai.resolve(200);
      await flush();
      expect(validation.getProviderDiscoveryState('anthropic')).toBe('ready');
      expect(validation.getProviderDiscoveryState('openai')).toBe('pending');
      expect(validation.isKeyValidationComplete()).toBe(strictSuccess);
      expect(writeModelsJson).not.toHaveBeenCalled();
      if (mode === 'warn' || strictSuccess) {
        expect(run).toHaveBeenCalledWith(expect.objectContaining({ modelList: { attempts: 1, result: 'loaded' } }));
      } else {
        expect(run).not.toHaveBeenCalled();
      }

      checks.openai.resolve(strictSuccess ? 200 : 401);
      models.openai.resolve(null);
      await flush();
      expect(validation.isKeyValidationComplete()).toBe(true);
      expect(validation.isModelFetchComplete()).toBe(true);
      expect(writeModelsJson).toHaveBeenCalledTimes(1);
      expect(validateRequestedModel).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(mode === 'strict' && !strictSuccess ? 0 : 1);
      if (mode === 'strict' && !strictSuccess) expect(exit).toHaveBeenCalledWith(1);
      if (strictSuccess) expect(exit).not.toHaveBeenCalled();
    } finally {
      await routing.shutdown();
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  test('same-provider subagent classification waits for the main discovery retry', async () => {
    const fs = require('fs');
    const path = require('path');
    const outputDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'awf-retry-'));
    const subagentsFile = path.join(outputDir, 'subagents.json');
    const conversation = [{ role: 'user', parts: [{ text: 'Classify failure logs.' }] }];
    fs.writeFileSync(subagentsFile, JSON.stringify({ reviewer: { provider: 'anthropic', conversation } }));
    const adapter = {
      name: 'anthropic', isEnabled: () => true, getTargetHost: () => 'api.anthropic.com',
      getModelsFetchConfig: () => ({ url: 'https://api.anthropic.com/v1/models', cacheKey: 'anthropic', opts: {} }),
    };
    const retry = deferred();
    discovery.fetchJson.mockResolvedValueOnce(null).mockImplementationOnce(() => retry.promise);
    validation.configureKeyValidation({ getRegisteredAdapters: () => [adapter] });
    await validation.fetchStartupModels([adapter]);
    const catalogue = {
      getSnapshot: jest.fn(async () => ({
        provider: 'anthropic', configured: true, discovery: 'complete',
        models: validation.cachedModels.anthropic.map(id => ({
          id, efforts: ['medium'], protocols: ['messages'], contextWindow: 128_000,
        })),
      })),
    };
    const classification = { labels: { task_type: 'analyze', scope: 'local', task_complexity: 'easy' }, mode: 'economy' };
    const classify = jest.fn(async request => ({
      system_prompt: 'classify', prompt: 'classify',
      ranked_choices: request.models.map(choice => ({ ...choice })),
    }));
    const { createSubagentClassifier } = require('./routing-subagents');
    const session = createProductionRoutingSession({
      rawConfig: JSON.stringify({
        provider: 'anthropic', objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/run/awf-routing/input/conversation.json' }, subagentsFile,
      }),
      outputDir,
      getAdapter: () => adapter,
      createController: () => ({ run: async () => ({ ok: true, selection: { provider: 'anthropic' } }) }),
      createSubagents: ({ initialSubagents }) => createSubagentClassifier({
        initialSubagents, subagentsFile, catalogue,
        planner: {
          health: async () => 204,
          capabilities: async () => ({
            name: 'gh-aw-router', version: '1.0.0',
            routing_profiles: [{ goal: 'cost', mode: 'economy' }, { goal: 'cost', mode: 'balanced' }, { goal: 'cost', mode: 'robust' }],
            execution_catalogue: { models: [] },
          }),
          classify,
        },
        executor: {
          execute: async () => ({
            statusCode: 200,
            body: Buffer.from(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(classification) }] })),
          }),
          checkBeforePrimary: jest.fn(),
        },
        observer: { record() {} },
      }),
    });
    try {
      delay.mockResolvedValueOnce(undefined);
      const startup = session.start({ waitForProvider: () => Promise.resolve() });
      await new Promise(resolve => setImmediate(resolve));
      expect(discovery.fetchJson).toHaveBeenCalledTimes(2);
      expect(catalogue.getSnapshot).not.toHaveBeenCalled();
      retry.resolve({ data: [{ id: 'claude-sonnet-5' }], has_more: false });
      await startup;
      expect(catalogue.getSnapshot).toHaveBeenCalledTimes(1);
      expect(classify).toHaveBeenCalledWith(expect.objectContaining({
        models: expect.arrayContaining([expect.objectContaining({ model: 'anthropic/claude-sonnet-5' })]),
      }), expect.anything());
      expect(session.getSubagentClassification('reviewer').classification).toEqual(classification);
      expect(JSON.parse(fs.readFileSync(path.join(outputDir, 'subagents-ready.json'))).status).toBe('ready');
    } finally {
      await session.shutdown();
      validation.configureKeyValidation({ getRegisteredAdapters: () => [] });
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  test.each([
    [401, 'provider_auth_failed', expect.stringContaining('HTTP 401')],
    [403, 'provider_auth_failed', expect.stringContaining('HTTP 403')],
    [503, 'provider_unavailable', 'The selected provider model catalogue is unavailable'],
  ])('reports catalogue startup failure with an HTTP %i validation result as %s', async (status, code, detail) => {
    process.env.AWF_VALIDATE_KEYS = 'warn';
    const adapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'private-test-credential' });
    discovery.httpProbe.mockResolvedValue(status);
    discovery.fetchJson.mockResolvedValue(null);
    await Promise.all([validation.validateApiKeys([adapter]), validation.fetchStartupModels([adapter])]);

    const observer = { record: jest.fn() };
    const controller = createProductionRoutingController({
      rawConfig: JSON.stringify({
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/run/awf-routing/input/conversation.json' },
      }),
      getAdapter: () => adapter,
      observer,
    });
    const result = await controller.run();
    expect(result).toMatchObject({
      ok: false,
      failure: { schema: 'awf-routing-failure/v1', code, detail, retryable: false },
    });
    expect(observer.record).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'failure', code, detail,
    }));
    expect(JSON.stringify([result, observer.record.mock.calls])).not.toContain('private-test-credential');
  });

  test.each([
    ['CONFIGURATION', 'inconclusive'],
    ['OIDC', 'inconclusive'],
    ['UNAUTHORIZED', 'auth_rejected'],
    ['UNSUPPORTED', 'inconclusive'],
    ['UNAVAILABLE', 'network_error'],
    ['MALFORMED_RESPONSE', 'inconclusive'],
  ].flatMap(([kind, status]) => [
    [kind, status, 'code'], [kind, status, 'brokerErrorCode'],
  ]))('preserves sanitized broker %s classification and strict policy via %s', async (kind, status, property) => {
    const code = `ERR_TOKEN_BROKER_${kind}`;
    const adapter = {
      name: 'copilot', renewableAuth: true,
      getValidationProbe: async () => {
        throw Object.assign(new Error('private-credential response body'), {
          code: 'token_broker_unavailable', [property]: code, detail: 'private-credential',
        });
      },
    };
    await validation.validateApiKeys([adapter]);
    expect(validation.keyValidationResults.copilot).toEqual({
      status, code, message: expect.stringContaining('Token broker'),
    });
    expect(validation.isKeyValidationComplete()).toBe(true);
    expect(discovery.httpProbe).not.toHaveBeenCalled();
    const diagnostics = JSON.stringify([validation.keyValidationResults, logRequest.mock.calls]);
    expect(diagnostics).not.toContain('private-credential');
    expect(diagnostics).not.toContain('Rotate the secret');
    expect(diagnostics).toContain('Check');
    if (kind === 'UNAUTHORIZED') expect(exit).toHaveBeenCalledWith(1);
    else expect(exit).not.toHaveBeenCalled();
    expect(logRequest).not.toHaveBeenCalledWith('info', 'key_validation', {
      message: 'All configured API keys validated successfully',
    });
  });

  test.each([
    ['ERR_TOKEN_BROKER_CONFIGURATION', 'inconclusive'],
    ['ERR_TOKEN_BROKER_OIDC', 'inconclusive'],
    ['ERR_TOKEN_BROKER_UNAUTHORIZED', 'auth_rejected'],
    ['ERR_TOKEN_BROKER_UNSUPPORTED', 'inconclusive'],
    ['ERR_TOKEN_BROKER_UNAVAILABLE', 'network_error'],
    ['ERR_TOKEN_BROKER_MALFORMED_RESPONSE', 'inconclusive'],
    ['ERR_TOKEN_BROKER_UNKNOWN-private-credential', 'network_error'],
  ])('actual adapter validation preserves sanitized acquisition classification for %s', async (code, status) => {
    const adapter = createCopilotTokenBrokerAdapter({}, {
      createTokenBrokerProvider: () => ({
        getToken: async () => { throw Object.assign(new Error('private-credential'), { code }); },
        shutdown() {},
      }),
    });
    await validation.validateApiKeys([adapter]);
    expect(validation.keyValidationResults.copilot).toEqual({
      status,
      code: code.includes('UNKNOWN') ? 'ERR_TOKEN_BROKER_UNAVAILABLE' : code,
      message: expect.stringContaining('Token broker'),
    });
    expect(adapter.isReady()).toBe(false);
    const diagnostics = JSON.stringify([validation.keyValidationResults, logRequest.mock.calls]);
    expect(diagnostics).not.toContain('private-credential');
    expect(diagnostics).not.toContain('Rotate the secret');
    if (status === 'auth_rejected') expect(exit).toHaveBeenCalledWith(1);
    else expect(exit).not.toHaveBeenCalled();
    adapter.shutdown();
  });

  test.each(['ERR_TOKEN_BROKER_UNKNOWN-private-credential', 'token_broker_unavailable', '__proto__', undefined]
    .flatMap(code => [[code, 'code'], [code, 'brokerErrorCode']]))(
    'does not leak or promote unknown broker code %s via %s to credential rejection', async (code, property) => {
      await validation.validateApiKeys([{
        name: 'copilot', renewableAuth: true,
        getValidationProbe: async () => { throw Object.assign(new Error('private-credential'), { [property]: code }); },
      }]);
      expect(validation.keyValidationResults.copilot).toEqual({
        status: 'network_error', code: 'ERR_TOKEN_BROKER_UNAVAILABLE',
        message: expect.stringContaining('Token broker is unavailable'),
      });
      expect(exit).not.toHaveBeenCalled();
      expect(JSON.stringify(logRequest.mock.calls)).not.toContain('private-credential');
      expect(JSON.stringify(logRequest.mock.calls)).not.toContain('Rotate the secret');
    }
  );

  test('retains static-secret strict rejection and rotation guidance', async () => {
    await validation.validateApiKeys([{
      name: 'openai', getValidationProbe: async () => { throw new Error('private-credential'); },
    }]);
    expect(validation.keyValidationResults.openai.status).toBe('auth_rejected');
    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.stringify(logRequest.mock.calls)).toContain('Rotate the secret');
    expect(JSON.stringify(logRequest.mock.calls)).not.toContain('private-credential');
  });

  test.each([200, 400])('accepts renewable HTTP %s validation', async status => {
    const adapter = renewableAdapter();
    discovery.httpProbe.mockResolvedValue(status);
    await validation.validateApiKeys([adapter]);
    expect(validation.keyValidationResults.copilot.status).toBe('valid');
    expect(adapter.isReady()).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    adapter.shutdown();
  });

  test('scopes BYOK model metadata to the fetched target', async () => {
    discovery.fetchJson.mockResolvedValue({
      data: [{ id: 'byok-model', capabilities: { supports: { streaming: true } } }],
    });
    await validation.fetchStartupModels([{
      name: 'copilot',
      getModelsFetchConfig: () => ({
        url: 'https://byok.example/v1/models', cacheKey: 'copilot', modelMetadataFormat: 'openai',
      }),
    }]);

    const records = getRuntimeModels('copilot');
    expect(records[0].scope).toEqual({
      provider: 'copilot', channel: 'copilot-api', deployment: 'https://byok.example',
    });
    expect(getRequestReasoning('byok-model', 'copilot', { copilot: records }, {}, {
      targetHost: 'byok.example', targetScheme: 'https',
    }).support).toBe('unknown');
  });

  test.each([401, 403])('late HTTP %s rejection revokes concurrently accepted renewable auth', async status => {
    const adapter = renewableAdapter();
    const probe = deferred();
    const started = deferred();
    discovery.httpProbe.mockImplementation(() => { started.resolve(); return probe.promise; });
    const validating = validation.validateApiKeys([adapter]);
    await started.promise;
    discovery.fetchJson.mockResolvedValue({ data: [{ id: 'gpt-4.1' }] });
    await validation.fetchStartupModels([adapter]);
    expect(adapter.isReady()).toBe(true);
    probe.resolve(status);
    await validating;
    expect(adapter.isReady()).toBe(false);
    expect(validation.keyValidationResults.copilot.status).toBe('auth_rejected');
    expect(exit).toHaveBeenCalledWith(1);
    expect(JSON.stringify(logRequest.mock.calls)).not.toContain('Rotate the secret');
    adapter.shutdown();
  });

  test.each([
    [200, 'null'], [200, 'rejected'], [400, 'null'], [400, 'rejected'],
  ])('late inconclusive model %s/%s cannot erase successful probe readiness', async (status, outcome) => {
    const adapter = renewableAdapter();
    const models = deferred();
    const started = deferred();
    discovery.fetchJson.mockImplementation(() => { started.resolve(); return models.promise; });
    discovery.httpProbe.mockResolvedValue(status);
    const fetching = validation.fetchStartupModels([adapter]);
    await started.promise;
    await validation.validateApiKeys([adapter]);
    expect(adapter.isReady()).toBe(true);
    if (outcome === 'rejected') models.reject(new Error('private-credential'));
    else models.resolve(null);
    await fetching;
    expect(adapter.isReady()).toBe(true);
    expect(validation.isModelFetchComplete()).toBe(true);
    expect(exit).not.toHaveBeenCalled();
    adapter.shutdown();
  });

  test.each([429, 500, 503, 'error'])('late transient probe %s cannot erase successful discovery readiness', async outcome => {
    const adapter = renewableAdapter();
    const probe = deferred();
    const started = deferred();
    discovery.httpProbe.mockImplementation(() => { started.resolve(); return probe.promise; });
    discovery.fetchJson.mockResolvedValue({ data: [{ id: 'gpt-4.1' }] });
    const validating = validation.validateApiKeys([adapter]);
    await started.promise;
    await validation.fetchStartupModels([adapter]);
    expect(adapter.isReady()).toBe(true);
    if (outcome === 'error') probe.reject(new Error('private-credential'));
    else probe.resolve(outcome);
    await validating;
    expect(adapter.isReady()).toBe(true);
    expect(validation.keyValidationResults.copilot.status).toBe(outcome === 'error' ? 'network_error' : 'inconclusive');
    expect(exit).not.toHaveBeenCalled();
    expect(JSON.stringify(logRequest.mock.calls)).not.toContain('private-credential');
    adapter.shutdown();
  });

  test.each(['models-null', 'models-error', 503, 'probe-error'])(
    'inconclusive %s alone cannot establish initial readiness', async outcome => {
      const adapter = renewableAdapter();
      if (outcome === 'models-null' || outcome === 'models-error') {
        if (outcome === 'models-error') discovery.fetchJson.mockRejectedValue(new Error('outage'));
        else discovery.fetchJson.mockResolvedValue(null);
        await validation.fetchStartupModels([adapter]);
      } else {
        if (outcome === 'probe-error') discovery.httpProbe.mockRejectedValue(new Error('outage'));
        else discovery.httpProbe.mockResolvedValue(outcome);
        await validation.validateApiKeys([adapter]);
      }
      expect(adapter.isReady()).toBe(false);
      expect(exit).not.toHaveBeenCalled();
      adapter.shutdown();
    }
  );
});

describe('per-provider discovery readiness and pagination', () => {
  const anthropicAdapter = () => ({
    name: 'anthropic',
    getModelsFetchConfig: () => ({
      url: 'https://api.anthropic.com/v1/models',
      opts: { method: 'GET', headers: { 'x-api-key': 'sk-ant-test', 'anthropic-version': '2023-06-01' } },
      cacheKey: 'anthropic',
    }),
  });

  const geminiAdapter = () => ({
    name: 'gemini',
    getModelsFetchConfig: () => ({
      url: 'https://generativelanguage.googleapis.com/v1beta/models',
      opts: { method: 'GET', headers: { 'x-goog-api-key': 'gem-test' } },
      cacheKey: 'gemini',
      modelMetadataFormat: 'gemini',
    }),
  });

  beforeEach(() => {
    jest.clearAllMocks();
    discovery.fetchJson.mockReset();
    discovery.httpProbe.mockReset();
    validation.resetKeyValidationState();
    validation.resetModelCacheState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    validation.resetModelCacheState();
  });

  test('tracks pending -> ready and pending -> failed transitions per provider', async () => {
    const anthropicGate = deferred();
    const openaiGate = deferred();
    const started = { anthropic: deferred(), openai: deferred() };

    discovery.fetchJson.mockImplementation((url) => {
      if (url.includes('anthropic')) {
        started.anthropic.resolve();
        return anthropicGate.promise;
      }
      started.openai.resolve();
      return openaiGate.promise;
    });

    const openaiAdapter = {
      name: 'openai',
      getModelsFetchConfig: () => ({
        url: 'https://api.openai.com/v1/models',
        opts: { method: 'GET', headers: { Authorization: 'Bearer sk-test' } },
        cacheKey: 'openai',
      }),
    };

    expect(validation.getProviderDiscoveryState('anthropic')).toBe('pending');
    expect(validation.getProviderDiscoveryState('openai')).toBe('pending');

    const startup = validation.fetchStartupModels([anthropicAdapter(), openaiAdapter]);
    await Promise.all([started.anthropic.promise, started.openai.promise]);

    expect(validation.getProviderDiscoveryState('anthropic')).toBe('pending');
    expect(validation.getProviderDiscoveryState('openai')).toBe('pending');

    anthropicGate.resolve({ data: [{ id: 'claude-sonnet-4-6' }], has_more: false });
    await expect(validation.waitForProviderDiscovery('anthropic', 500)).resolves.toBe('ready');
    expect(validation.getProviderDiscoveryState('anthropic')).toBe('ready');
    expect(validation.getProviderDiscoveryState('openai')).toBe('pending');

    openaiGate.resolve(null);
    await startup;
    expect(validation.getProviderDiscoveryState('openai')).toBe('failed');
    expect(validation.cachedModels.anthropic).toEqual(['claude-sonnet-4-6']);
    expect(validation.cachedModels.openai).toBeNull();
  });

  test('distinguishes ready-but-empty inventory from failed discovery', async () => {
    discovery.fetchJson
      .mockResolvedValueOnce({ data: [], has_more: false })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ something: 'unexpected' });

    const openaiAdapter = {
      name: 'openai',
      getModelsFetchConfig: () => ({
        url: 'https://api.openai.com/v1/models',
        opts: { method: 'GET', headers: {} },
        cacheKey: 'openai',
      }),
    };
    const copilotAdapter = {
      name: 'copilot',
      getModelsFetchConfig: () => ({
        url: 'https://api.githubcopilot.com/models',
        opts: { method: 'GET', headers: {} },
        cacheKey: 'copilot',
      }),
    };

    await validation.fetchStartupModels([anthropicAdapter(), openaiAdapter, copilotAdapter]);

    expect(validation.getProviderDiscoveryState('anthropic')).toBe('ready');
    expect(validation.cachedModels.anthropic).toEqual([]);
    expect(getRuntimeModels('anthropic')).toEqual([]);

    expect(validation.getProviderDiscoveryState('openai')).toBe('failed');
    expect(validation.cachedModels.openai).toBeNull();
    expect(getRuntimeModels('openai')).toBeNull();

    expect(validation.getProviderDiscoveryState('copilot')).toBe('failed');
    expect(validation.cachedModels.copilot).toBeNull();
  });

  test('follows multi-page Anthropic /v1/models pagination atomically and deduplicates models', async () => {
    const page2Gate = deferred();
    const page2Started = deferred();

    discovery.fetchJson
      .mockResolvedValueOnce({
        data: [
          { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
          { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
        ],
        has_more: true,
        first_id: 'claude-opus-4-6',
        last_id: 'claude-sonnet-4-6',
      })
      .mockImplementationOnce((url) => {
        page2Started.resolve(url);
        return page2Gate.promise;
      })
      .mockResolvedValueOnce({
        data: [{ id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5' }],
        has_more: false,
        first_id: 'claude-haiku-4-5',
        last_id: 'claude-haiku-4-5',
      });

    const startup = validation.fetchStartupModels([anthropicAdapter()]);
    const page2Url = await page2Started.promise;

    // Snapshot must not be published until pagination completes.
    expect(page2Url).toBe('https://api.anthropic.com/v1/models?after_id=claude-sonnet-4-6');
    expect(validation.getProviderDiscoveryState('anthropic')).toBe('pending');
    expect(validation.cachedModels.anthropic).toBeUndefined();
    expect(getRuntimeModels('anthropic')).toBeNull();

    page2Gate.resolve({
      data: [
        { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
        { id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' },
      ],
      has_more: true,
      first_id: 'claude-sonnet-4-6',
      last_id: 'claude-sonnet-4-5',
    });

    await startup;

    expect(discovery.fetchJson).toHaveBeenNthCalledWith(
      1,
      'https://api.anthropic.com/v1/models',
      expect.objectContaining({ method: 'GET' }),
      10_000,
    );
    expect(discovery.fetchJson).toHaveBeenNthCalledWith(
      2,
      'https://api.anthropic.com/v1/models?after_id=claude-sonnet-4-6',
      expect.objectContaining({ method: 'GET' }),
      expect.any(Number),
    );
    expect(discovery.fetchJson).toHaveBeenNthCalledWith(
      3,
      'https://api.anthropic.com/v1/models?after_id=claude-sonnet-4-5',
      expect.objectContaining({ method: 'GET' }),
      expect.any(Number),
    );
    expect(validation.getProviderDiscoveryState('anthropic')).toBe('ready');
    expect(validation.cachedModels.anthropic).toEqual([
      'claude-haiku-4-5',
      'claude-opus-4-6',
      'claude-sonnet-4-5',
      'claude-sonnet-4-6',
    ]);
    expect(getRuntimeModels('anthropic').map(r => r.id)).toEqual([
      'claude-haiku-4-5',
      'claude-opus-4-6',
      'claude-sonnet-4-5',
      'claude-sonnet-4-6',
    ]);
  });

  test('follows Gemini nextPageToken pagination', async () => {
    discovery.fetchJson
      .mockResolvedValueOnce({
        models: [{ name: 'models/gemini-2.5-pro' }],
        nextPageToken: 'tok-page-2',
      })
      .mockResolvedValueOnce({
        models: [{ name: 'models/gemini-2.5-flash' }],
        nextPageToken: '',
      });

    await validation.fetchStartupModels([geminiAdapter()]);

    expect(discovery.fetchJson).toHaveBeenNthCalledWith(
      2,
      'https://generativelanguage.googleapis.com/v1beta/models?pageToken=tok-page-2',
      expect.any(Object),
      expect.any(Number),
    );
    expect(validation.getProviderDiscoveryState('gemini')).toBe('ready');
    expect(validation.cachedModels.gemini).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
  });

  test.each([
    ['page-two HTTP failure', () => {
      discovery.fetchJson
        .mockResolvedValueOnce({ data: [{ id: 'claude-page-1' }], has_more: true, last_id: 'claude-page-1' })
        .mockResolvedValueOnce(null);
    }],
    ['missing pagination cursor', () => {
      discovery.fetchJson
        .mockResolvedValueOnce({ data: [{ id: 'claude-page-1' }], has_more: true });
    }],
    ['duplicate pagination cursor loop', () => {
      discovery.fetchJson
        .mockResolvedValueOnce({ data: [{ id: 'claude-page-1' }], has_more: true, last_id: 'same-cursor' })
        .mockResolvedValueOnce({ data: [{ id: 'claude-page-2' }], has_more: true, last_id: 'same-cursor' });
    }],
    ['page cap exceeded', () => {
      let n = 0;
      discovery.fetchJson.mockImplementation(async () => {
        n += 1;
        return { data: [{ id: `claude-page-${n}` }], has_more: true, last_id: `cursor-${n}` };
      });
    }],
    ['time budget exceeded before page two', () => {
      let now = 1_000;
      jest.spyOn(performance, 'now').mockImplementation(() => now);
      discovery.fetchJson.mockImplementationOnce(async () => {
        now += 20_000;
        return { data: [{ id: 'claude-page-1' }], has_more: true, last_id: 'claude-page-1' };
      });
    }],
    ['final page arriving after the 15s time budget', () => {
      let now = 1_000;
      jest.spyOn(performance, 'now').mockImplementation(() => now);
      discovery.fetchJson
        .mockImplementationOnce(async () => {
          now += 9_000;
          return { data: [{ id: 'claude-page-1' }], has_more: true, last_id: 'claude-page-1' };
        })
        .mockImplementationOnce(async () => {
          now += 7_000;
          return { data: [{ id: 'claude-page-2' }], has_more: false };
        });
    }],
    ['malformed has_more field', () => {
      discovery.fetchJson.mockResolvedValueOnce({ data: [{ id: 'claude-page-1' }], has_more: 'true' });
    }],
    ['continuation page omitting has_more', () => {
      discovery.fetchJson
        .mockResolvedValueOnce({ data: [{ id: 'claude-page-1' }], has_more: true, last_id: 'claude-page-1' })
        .mockResolvedValueOnce({ data: [{ id: 'claude-page-2' }] });
    }],
    ['non-empty data array with no usable IDs', () => {
      discovery.fetchJson.mockResolvedValueOnce({ data: [{}], has_more: false });
    }],
    ['whitespace-only data model IDs', () => {
      discovery.fetchJson.mockResolvedValueOnce({ data: [{ id: '   ' }], has_more: false });
    }],
  ])('marks startup discovery failed without publishing page one on %s', async (_label, setupMock) => {
    setupMock();
    await validation.fetchStartupModels([anthropicAdapter()]);

    expect(validation.getProviderDiscoveryState('anthropic')).toBe('failed');
    expect(validation.cachedModels.anthropic).toBeNull();
    expect(getRuntimeModels('anthropic')).toBeNull();
  });

  test.each([
    ['numeric Gemini nextPageToken', { models: [{ name: 'models/gemini-2.5-pro' }], nextPageToken: 123 }],
    ['whitespace-only Gemini nextPageToken', { models: [{ name: 'models/gemini-2.5-pro' }], nextPageToken: '   ' }],
    ['non-empty Gemini models array with no usable IDs', { models: [{}] }],
    ['whitespace-only Gemini model name', { models: [{ name: 'models/   ' }] }],
  ])('preserves prior ready Gemini snapshot when refresh receives %s', async (_label, malformedPayload) => {
    const adapter = geminiAdapter();
    validation.configureKeyValidation({ getRegisteredAdapters: () => [adapter] });

    discovery.fetchJson.mockResolvedValueOnce({
      models: [{ name: 'models/gemini-2.5-pro' }, { name: 'models/gemini-2.5-flash' }],
    });
    await validation.fetchStartupModels([adapter]);
    expect(validation.getProviderDiscoveryState('gemini')).toBe('ready');
    expect(validation.cachedModels.gemini).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);

    logRequest.mockClear();
    discovery.fetchJson.mockResolvedValueOnce(malformedPayload);
    await validation.refreshProviderModelsForResolution('gemini');

    expect(validation.getProviderDiscoveryState('gemini')).toBe('ready');
    expect(validation.cachedModels.gemini).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
    expect(getRuntimeModels('gemini').map(r => r.id)).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
    expect(logRequest).toHaveBeenCalledWith(
      'warn',
      'model_cache_refresh_failed',
      expect.objectContaining({ provider: 'gemini', reason: 'invalid_response' }),
    );
  });

  test('preserves prior ready snapshot and logs when refresh fails mid-pagination', async () => {
    const adapter = anthropicAdapter();
    validation.configureKeyValidation({ getRegisteredAdapters: () => [adapter] });

    discovery.fetchJson
      .mockResolvedValueOnce({ data: [{ id: 'claude-page-1' }], has_more: true, last_id: 'claude-page-1' })
      .mockResolvedValueOnce({ data: [{ id: 'claude-page-2' }], has_more: false, last_id: 'claude-page-2' });

    await validation.fetchStartupModels([adapter]);
    expect(validation.getProviderDiscoveryState('anthropic')).toBe('ready');
    expect(validation.cachedModels.anthropic).toEqual(['claude-page-1', 'claude-page-2']);

    logRequest.mockClear();
    discovery.fetchJson
      .mockResolvedValueOnce({ data: [{ id: 'claude-new-page-1' }], has_more: true, last_id: 'claude-new-page-1' })
      .mockResolvedValueOnce(null);

    await validation.refreshProviderModelsForResolution('anthropic');

    expect(validation.getProviderDiscoveryState('anthropic')).toBe('ready');
    expect(validation.cachedModels.anthropic).toEqual(['claude-page-1', 'claude-page-2']);
    expect(getRuntimeModels('anthropic').map(r => r.id)).toEqual(['claude-page-1', 'claude-page-2']);
    expect(logRequest).toHaveBeenCalledWith(
      'warn',
      'model_cache_refresh_failed',
      expect.objectContaining({ provider: 'anthropic', reason: 'fetch_failed', pages_fetched: 1 }),
    );
  });

  test('refresh can recover a failed provider and publish multi-page results atomically', async () => {
    const adapter = anthropicAdapter();
    validation.configureKeyValidation({ getRegisteredAdapters: () => [adapter] });

    discovery.fetchJson.mockResolvedValueOnce(null);
    await validation.fetchStartupModels([adapter]);
    expect(validation.getProviderDiscoveryState('anthropic')).toBe('failed');

    discovery.fetchJson
      .mockResolvedValueOnce({ data: [{ id: 'claude-a' }], has_more: true, last_id: 'claude-a' })
      .mockResolvedValueOnce({ data: [{ id: 'claude-b' }], has_more: false });

    await validation.refreshProviderModelsForResolution('anthropic');
    expect(validation.getProviderDiscoveryState('anthropic')).toBe('ready');
    expect(validation.cachedModels.anthropic).toEqual(['claude-a', 'claude-b']);
  });

  test('waitForProviderDiscovery resolves on pending transitions, respects deadline, and never triggers fetches', async () => {
    // Pending before startup: times out cleanly without fetching.
    await expect(validation.waitForProviderDiscovery('anthropic', 25)).resolves.toBe('pending');
    expect(discovery.fetchJson).not.toHaveBeenCalled();

    // Waiting while startup is in flight resolves as soon as provider finishes.
    const gate = deferred();
    const started = deferred();
    discovery.fetchJson.mockImplementationOnce(() => {
      started.resolve();
      return gate.promise;
    });

    const startup = validation.fetchStartupModels([anthropicAdapter()]);
    await started.promise;

    const waitingReady = validation.waitForProviderDiscovery('anthropic', 5_000);
    const waitingUnconfigured = validation.waitForProviderDiscovery('openai', 5_000);
    gate.resolve({ data: [{ id: 'claude-sonnet-4-6' }], has_more: false });

    await expect(waitingReady).resolves.toBe('ready');
    await expect(waitingUnconfigured).resolves.toBe('failed');
    await startup;

    // Subsequent calls return immediately without triggering any fetch.
    const callCount = discovery.fetchJson.mock.calls.length;
    await expect(validation.waitForProviderDiscovery('anthropic', 5_000)).resolves.toBe('ready');
    await expect(validation.waitForProviderDiscovery('openai', 5_000)).resolves.toBe('failed');
    expect(discovery.fetchJson).toHaveBeenCalledTimes(callCount);
  });

  test('deduplicates overlapping startup and refresh discovery runs per provider', async () => {
    const adapter = anthropicAdapter();
    validation.configureKeyValidation({ getRegisteredAdapters: () => [adapter] });

    const page1Gate = deferred();
    const started = deferred();
    discovery.fetchJson
      .mockImplementationOnce(() => {
        started.resolve();
        return page1Gate.promise;
      })
      .mockResolvedValueOnce({
        data: [{ id: 'claude-page-2' }],
        has_more: false,
      });

    const startup = validation.fetchStartupModels([adapter]);
    await started.promise;

    const refresh1 = validation.refreshProviderModelsForResolution('anthropic');
    const refresh2 = validation.refreshProviderModelsForResolution('anthropic');

    page1Gate.resolve({
      data: [{ id: 'claude-page-1' }],
      has_more: true,
      last_id: 'claude-page-1',
    });

    await Promise.all([startup, refresh1, refresh2]);

    // Only one 2-page discovery pass should have executed across all three overlapping callers.
    expect(discovery.fetchJson).toHaveBeenCalledTimes(2);
    expect(validation.getProviderDiscoveryState('anthropic')).toBe('ready');
    expect(validation.cachedModels.anthropic).toEqual(['claude-page-1', 'claude-page-2']);
  });

  test('settles provider to failed when startup joins a pre-startup refresh whose config resolves null', async () => {
    const configGate = deferred();
    const adapter = {
      name: 'anthropic',
      getModelsFetchConfig: jest.fn(() => configGate.promise),
    };
    validation.configureKeyValidation({ getRegisteredAdapters: () => [adapter] });

    const refresh = validation.refreshProviderModelsForResolution('anthropic');
    const startup = validation.fetchStartupModels([adapter]);
    const waiting = validation.waitForProviderDiscovery('anthropic', 5_000);

    configGate.resolve(null);
    await Promise.all([refresh, startup]);

    await expect(waiting).resolves.toBe('failed');
    expect(validation.getProviderDiscoveryState('anthropic')).toBe('failed');
    expect(adapter.getModelsFetchConfig).toHaveBeenCalledTimes(1);
  });

  test('normalizes Gemini models list metadata strictly by name before deduplication', async () => {
    discovery.fetchJson.mockResolvedValueOnce({
      models: [
        { id: 'gemini-a', displayName: 'wrong' },
        { name: 'models/gemini-a', displayName: 'correct' },
      ],
    });

    await validation.fetchStartupModels([geminiAdapter()]);

    expect(validation.cachedModels.gemini).toEqual(['gemini-a']);
    expect(getRuntimeModels('gemini')).toEqual([
      expect.objectContaining({ id: 'gemini-a', displayName: 'correct' }),
    ]);
  });
});
