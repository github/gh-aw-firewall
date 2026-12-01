'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const { createManagementHandlers } = require('./management');
const { buildNormalizedCatalogueSnapshot, createRoutingCatalogue } = require('./routing-catalogue');
const { parseProviderModelMetadata } = require('./runtime-model-catalog');
const { createRoutingController } = require('./routing-controller');
const { createRoutingError } = require('./routing-errors');
const { createRoutingProviderExecutor } = require('./routing-provider-executor');
const { createCopilotAdapter } = require('./providers/copilot');
const { createOpenAIAdapter } = require('./providers/openai');
const { createAnthropicAdapter } = require('./providers/anthropic');
const { GOOGLE_PROVIDER_ADAPTER_FACTORIES } = require('./providers/google-adapter');
const { createFoundryAdapter } = require('./providers/foundry');
const createGeminiAdapter = GOOGLE_PROVIDER_ADAPTER_FACTORIES.gemini;
const createVertexAdapter = GOOGLE_PROVIDER_ADAPTER_FACTORIES.vertex;
const { parseRoutingConfig } = require('./routing-config');
const { resetProviderPricingOverlaysForTests } = require('./provider-pricing-overlays');
const { resetMaxModelMultiplierGuardForTests } = require('./guards/max-model-multiplier-guard');
const {
  resetAiCreditsGuardForTests,
  getAiCreditsReflectState,
  applyAiCreditsUsage,
  checkModelPricing,
  resolveModelPricing,
} = require('./guards/ai-credits-guard');
const { resetMaxRunsGuardForTests, applyMaxRunsInvocation } = require('./guards/max-runs-guard');
const {
  MAX_CANDIDATE_MODEL_PATTERNS,
  MAX_CANDIDATE_MODEL_PATTERN_LENGTH,
  MAX_SELECT_MODEL_BODY_BYTES,
  selectTierFallbackCandidates,
  validateSelectModelRequest,
} = require('./tier-model-selector');

const CONVERSATION = [{ role: 'user', parts: [{ text: 'fix the failing test' }] }];

function createTestServer(handlers) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      if (!handlers.handleManagementEndpoint(req, res)) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      resolve({
        server,
        port: address.port,
        close: () => new Promise(done => server.close(done)),
      });
    });
  });
}

function sendHttpRequest(port, { method = 'POST', path = '/select-model', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const payload = typeof body === 'string' || Buffer.isBuffer(body)
      ? body
      : (body !== undefined ? JSON.stringify(body) : undefined);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
      method,
      headers: {
        ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = JSON.parse(raw);
        } catch {
          // leave null
        }
        resolve({ statusCode: res.statusCode, headers: res.headers, raw, json });
      });
    });
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function makeManagementHandlers({
  adapters,
  cachedModels = {},
  routingModelMetadata = {},
  discoveryStates = {},
  waitForProviderDiscovery,
  waitForPricingCatalogue,
  modelPolicy = null,
  selectModelDiscoveryWaitMs = 50,
  selectModelBodyReadTimeoutMs = 500,
  selectModelMaxBodyBytes = MAX_SELECT_MODEL_BODY_BYTES,
  codingTiers,
} = {}) {
  return createManagementHandlers({
    getAdapters: () => adapters,
    getCachedModels: () => cachedModels,
    getRuntimeModelMetadata: () => ({}),
    getRoutingModelMetadata: () => routingModelMetadata,
    isModelFetchComplete: () => true,
    getProviderDiscoveryState: provider => discoveryStates[provider] ?? 'ready',
    waitForProviderDiscovery: waitForProviderDiscovery || (async provider => discoveryStates[provider] ?? 'ready'),
    ...(waitForPricingCatalogue ? { waitForPricingCatalogue } : {}),
    selectModelDiscoveryWaitMs,
    selectModelBodyReadTimeoutMs,
    selectModelMaxBodyBytes,
    modelPolicy,
    codingTiers,
    getKeyValidationState: () => ({ complete: true, results: {} }),
    getLimiter: () => ({ getAllStatus: () => ({}) }),
    getModelAliases: () => null,
    getModelFallback: () => ({ enabled: false, strategy: 'none' }),
    getEffectiveModelFallback: () => ({}),
    getAiCreditsUsage: () => ({}),
    getMaxRunsUsage: () => ({}),
    getMaxCacheMissesUsage: () => ({}),
    getPermissionDeniedUsage: () => ({}),
  });
}

async function runRoutingControllerFallback({
  provider,
  adapter,
  discoveredModels,
  runtimeModels,
  policy = {},
  candidateModels,
  endpoints,
  supportedEfforts,
  allowNoEffort,
  objective = { goal: 'cost', mode: 'balanced' },
  codingTiers,
}) {
  const catalogue = createRoutingCatalogue({
    getAdapter: name => (name === provider ? adapter : null),
    getDiscoveredModels: name => (name === provider ? discoveredModels : null),
    getRuntimeModels: name => (name === provider ? runtimeModels : null),
  });
  const executor = createRoutingProviderExecutor({
    getAdapter: name => (name === provider ? adapter : null),
    proxyRequest: jest.fn(),
    checkRateLimit: () => false,
  });
  const unavailablePlanner = {
    health: async () => { throw createRoutingError('router_unavailable', 'router down'); },
    capabilities: async () => { throw createRoutingError('router_unavailable', 'router down'); },
    classify: async () => { throw createRoutingError('router_unavailable', 'router down'); },
    route: async () => { throw createRoutingError('router_unavailable', 'router down'); },
  };
  const controller = createRoutingController({
    config: {
      provider,
      objective,
      task: { conversationFile: '/unused' },
      ...(candidateModels ? { candidateModels } : {}),
      ...(endpoints ? { endpoints } : {}),
      ...(supportedEfforts ? { supportedEfforts } : {}),
      ...(allowNoEffort !== undefined ? { allowNoEffort } : {}),
    },
    planner: unavailablePlanner,
    catalogue,
    policy,
    loadConversation: async () => CONVERSATION,
    executor,
    observer: { record: jest.fn() },
    ...(codingTiers ? { codingTiers } : {}),
  });
  return controller.run();
}

describe('shared tier-fallback core and POST /select-model', () => {
  const savedEnv = {};
  const ENV_KEYS = [
    'AWF_MAX_MODEL_MULTIPLIER',
    'AWF_MODEL_MULTIPLIERS',
    'AWF_DEFAULT_MODEL_MULTIPLIER',
    'AWF_MAX_AI_CREDITS',
    'AWF_DEFAULT_AI_CREDITS_PRICING',
    'AWF_API_PROXY_PROVIDERS',
    'AWF_MAX_RUNS',
  ];

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
    resetMaxModelMultiplierGuardForTests();
    resetAiCreditsGuardForTests();
    resetProviderPricingOverlaysForTests();
    resetMaxRunsGuardForTests();
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    resetMaxModelMultiplierGuardForTests();
    resetAiCreditsGuardForTests();
    resetProviderPricingOverlaysForTests();
    resetMaxRunsGuardForTests();
    jest.restoreAllMocks();
  });

  describe('parity between routing-controller.js fallback and POST /select-model', () => {
    it('matches across Copilot, native OpenAI, and native Anthropic (including objective modes)', async () => {
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const openaiAdapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
      const anthropicAdapter = createAnthropicAdapter({ ANTHROPIC_API_KEY: 'sk-ant-test' });

      const cases = [
        {
          name: 'copilot standard default',
          provider: 'copilot',
          adapter: copilotAdapter,
          discoveredModels: ['gpt-6.2-sol', 'claude-opus-5.5', 'claude-haiku-4.5'],
          runtimeModels: [
            { id: 'gpt-6.2-sol', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
            { id: 'claude-opus-5.5', supportedEndpoints: ['/chat/completions', '/v1/messages'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
            { id: 'claude-haiku-4.5', supportedEndpoints: ['/chat/completions', '/v1/messages'], supportedReasoningEfforts: [] },
          ],
          endpoints: ['/responses', '/chat/completions'],
          supportedEfforts: ['low', 'medium', 'high'],
          routingMode: 'balanced',
          selectorObjective: 'default',
          expected: {
            provider: 'copilot',
            wire_model: 'gpt-6.2-sol',
            endpoint: '/responses',
            effort: 'medium',
            tier: 'standard',
          },
        },
        {
          name: 'copilot robust objective prefers premium over standard',
          provider: 'copilot',
          adapter: copilotAdapter,
          discoveredModels: ['gpt-6.2-sol', 'claude-opus-5.5'],
          runtimeModels: [
            { id: 'gpt-6.2-sol', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
            { id: 'claude-opus-5.5', supportedEndpoints: ['/chat/completions', '/v1/messages'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
          ],
          endpoints: ['/responses', '/chat/completions'],
          supportedEfforts: ['low', 'medium', 'high'],
          routingMode: 'robust',
          selectorObjective: 'robust',
          expected: {
            provider: 'copilot',
            wire_model: 'claude-opus-5.5',
            endpoint: '/chat/completions',
            effort: 'medium',
            tier: 'premium',
          },
        },
        {
          name: 'native OpenAI excludes non-exact gpt-4o-transcribe and picks exact-ID gpt-5.4',
          provider: 'openai',
          adapter: openaiAdapter,
          discoveredModels: ['gpt-4o-transcribe', 'gpt-5.4', 'gpt-5.4-mini'],
          runtimeModels: [
            { id: 'gpt-4o-transcribe' },
            { id: 'gpt-5.4' },
            { id: 'gpt-5.4-mini' },
          ],
          endpoints: ['/responses', '/chat/completions'],
          supportedEfforts: ['low', 'medium', 'high'],
          routingMode: 'balanced',
          selectorObjective: 'default',
          expected: {
            provider: 'openai',
            wire_model: 'gpt-5.4',
            endpoint: '/responses',
            effort: 'medium',
            tier: 'unclassified',
          },
        },
        {
          name: 'native Anthropic selects standard claude-sonnet-4-6 on /v1/messages',
          provider: 'anthropic',
          adapter: anthropicAdapter,
          discoveredModels: ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6'],
          runtimeModels: [
            { id: 'claude-haiku-4-5-20251001' },
            { id: 'claude-sonnet-4-6' },
          ],
          endpoints: ['/v1/messages'],
          supportedEfforts: ['low', 'medium', 'high'],
          routingMode: 'balanced',
          selectorObjective: 'default',
          expected: {
            provider: 'anthropic',
            wire_model: 'claude-sonnet-4-6',
            endpoint: '/v1/messages',
            effort: 'medium',
            tier: 'standard',
          },
        },
      ];

      for (const tc of cases) {
        const routed = await runRoutingControllerFallback({
          provider: tc.provider,
          adapter: tc.adapter,
          discoveredModels: tc.discoveredModels,
          runtimeModels: tc.runtimeModels,
          endpoints: tc.endpoints,
          supportedEfforts: tc.supportedEfforts,
          objective: { goal: 'cost', mode: tc.routingMode },
        });
        expect(routed.ok).toBe(true);
        expect(routed.selection.selection_source).toBe('fallback');

        const handlers = makeManagementHandlers({
          adapters: [tc.adapter],
          cachedModels: { [tc.provider]: tc.discoveredModels },
          routingModelMetadata: { [tc.provider]: tc.runtimeModels },
          discoveryStates: { [tc.provider]: 'ready' },
        });
        const srv = await createTestServer(handlers);
        try {
          const resp = await sendHttpRequest(srv.port, {
            body: {
              provider: tc.provider,
              endpoints: tc.endpoints,
              candidate_models: null,
              supported_efforts: tc.supportedEfforts,
              allow_no_effort: true,
              effort_override: null,
              objective: tc.selectorObjective,
            },
          });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toEqual({
            status: 'selected',
            selection_source: 'tier_fallback',
            ...tc.expected,
          });
          expect({
            provider: resp.json.provider,
            wire_model: resp.json.wire_model,
            endpoint: resp.json.endpoint,
            effort: resp.json.effort,
            tier: resp.json.tier,
          }).toEqual({
            provider: routed.selection.provider,
            wire_model: routed.selection.wire_model,
            endpoint: routed.selection.endpoint,
            effort: routed.selection.choice.effort ?? null,
            tier: routed.selection.fallback_tier,
          });
        } finally {
          await srv.close();
        }
      }
    });

    it.each(['claude-haiku-4-5-20251001', 'claude-haiku-4-5'])(
      'selects native %s on Messages only when effort can be omitted',
      async model => {
        const provider = 'anthropic';
        const adapter = createAnthropicAdapter({ ANTHROPIC_API_KEY: 'sk-ant-test' });
        const discoveredModels = [model];
        const runtimeModels = [{ id: model }];
        const endpoints = ['/v1/messages'];
        const supportedEfforts = ['low', 'medium', 'high'];
        const handlers = makeManagementHandlers({
          adapters: [adapter],
          cachedModels: { [provider]: discoveredModels },
          routingModelMetadata: { [provider]: runtimeModels },
        });
        const srv = await createTestServer(handlers);
        const body = { provider, endpoints, supported_efforts: supportedEfforts };
        const expected = { provider, wire_model: model, endpoint: '/v1/messages' };
        try {
          const resp = await sendHttpRequest(srv.port, { body });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toEqual({
            status: 'selected',
            ...expected,
            effort: null,
            tier: 'lightweight',
            selection_source: 'tier_fallback',
          });

          for (const constraint of [{ effort_override: 'high' }, { allow_no_effort: false }]) {
            const excluded = await sendHttpRequest(srv.port, { body: { ...body, ...constraint } });
            expect(excluded.statusCode).toBe(200);
            expect(excluded.json).toEqual({ status: 'no_eligible_candidate', provider });
          }
        } finally {
          await srv.close();
        }

        const routed = await runRoutingControllerFallback({
          provider, adapter, discoveredModels, runtimeModels, endpoints, supportedEfforts,
        });
        expect(routed).toMatchObject({
          ok: true,
          selection: { ...expected, fallback_tier: 'lightweight', selection_source: 'fallback' },
        });
        expect(routed.selection.choice).not.toHaveProperty('effort');
      },
    );

    it('awaits pending paginated Anthropic discovery (FW-3b1) and selects a page-two model matching routing fallback', async () => {
      jest.resetModules();
      let releasePage2;
      const page2Gate = new Promise(resolve => { releasePage2 = resolve; });
      const fetchedUrls = [];

      jest.doMock('./model-discovery', () => {
        const actual = jest.requireActual('./model-discovery');
        return {
          ...actual,
          fetchJson: jest.fn(async (url) => {
            fetchedUrls.push(url);
            if (!url.includes('after_id=')) {
              return {
                data: [{ id: 'claude-haiku-4-5-20251001' }],
                has_more: true,
                last_id: 'claude-haiku-4-5-20251001',
              };
            }
            await page2Gate;
            return {
              data: [{ id: 'claude-sonnet-4-6' }],
              has_more: false,
              last_id: 'claude-sonnet-4-6',
            };
          }),
        };
      });

      const keyValidation = require('./key-validation');
      const { createManagementHandlers: createHandlersIsolated } = require('./management');
      const { createAnthropicAdapter: createAnthropicIsolated } = require('./providers/anthropic');
      const { createRoutingCatalogue: createCatalogueIsolated } = require('./routing-catalogue');
      const { createRoutingController: createControllerIsolated } = require('./routing-controller');
      const { createRoutingProviderExecutor: createExecutorIsolated } = require('./routing-provider-executor');
      const { createRoutingError: createErrorIsolated } = require('./routing-errors');

      keyValidation.resetModelCacheState();
      const adapter = createAnthropicIsolated({ ANTHROPIC_API_KEY: 'sk-ant-paginated' });
      const handlers = createHandlersIsolated({
        getAdapters: () => [adapter],
        getCachedModels: () => keyValidation.cachedModels,
        getRuntimeModelMetadata: () => ({}),
        getRoutingModelMetadata: () => ({ anthropic: keyValidation.getRuntimeModels('anthropic') || [] }),
        isModelFetchComplete: () => keyValidation.isModelFetchComplete(),
        getProviderDiscoveryState: provider => keyValidation.getProviderDiscoveryState(provider),
        waitForProviderDiscovery: (provider, timeoutMs) => keyValidation.waitForProviderDiscovery(provider, timeoutMs),
        selectModelDiscoveryWaitMs: 2_000,
        getKeyValidationState: () => ({ complete: true, results: {} }),
        getLimiter: () => ({ getAllStatus: () => ({}) }),
        getModelAliases: () => null,
        getModelFallback: () => ({ enabled: false, strategy: 'none' }),
        getEffectiveModelFallback: () => ({}),
        getAiCreditsUsage: () => ({}),
        getMaxRunsUsage: () => ({}),
        getMaxCacheMissesUsage: () => ({}),
        getPermissionDeniedUsage: () => ({}),
      });

      const srv = await createTestServer(handlers);
      try {
        const discoveryPromise = keyValidation.fetchStartupModels([adapter]);
        // Wait a tick so page 1 completes and page 2 is blocked (state is still pending).
        await new Promise(resolve => setTimeout(resolve, 20));
        expect(keyValidation.getProviderDiscoveryState('anthropic')).toBe('pending');
        expect(fetchedUrls).toHaveLength(2);

        const selectPromise = sendHttpRequest(srv.port, {
          body: {
            provider: 'anthropic',
            endpoints: ['/v1/messages'],
            candidate_models: null,
            supported_efforts: ['low', 'medium', 'high'],
            allow_no_effort: true,
            effort_override: null,
            objective: 'default',
          },
        });

        await new Promise(resolve => setTimeout(resolve, 20));
        // POST /select-model must not trigger any additional upstream fetches.
        expect(fetchedUrls).toHaveLength(2);

        releasePage2();
        await discoveryPromise;

        const resp = await selectPromise;
        expect(resp.statusCode).toBe(200);
        expect(resp.json).toEqual({
          status: 'selected',
          provider: 'anthropic',
          wire_model: 'claude-sonnet-4-6',
          endpoint: '/v1/messages',
          effort: 'medium',
          tier: 'standard',
          selection_source: 'tier_fallback',
        });

        // Verify exact parity with routing-controller.js fallback on the same discovered snapshot.
        const catalogue = createCatalogueIsolated({
          getAdapter: name => (name === 'anthropic' ? adapter : null),
          getDiscoveredModels: name => keyValidation.cachedModels[name],
          getRuntimeModels: name => keyValidation.getRuntimeModels(name),
        });
        const routed = await createControllerIsolated({
          config: {
            provider: 'anthropic',
            objective: { goal: 'cost', mode: 'balanced' },
            task: { conversationFile: '/unused' },
            endpoints: ['/v1/messages'],
            supportedEfforts: ['low', 'medium', 'high'],
          },
          planner: {
            health: async () => { throw createErrorIsolated('router_unavailable', 'down'); },
            capabilities: async () => { throw createErrorIsolated('router_unavailable', 'down'); },
            classify: async () => { throw createErrorIsolated('router_unavailable', 'down'); },
            route: async () => { throw createErrorIsolated('router_unavailable', 'down'); },
          },
          catalogue,
          loadConversation: async () => CONVERSATION,
          executor: createExecutorIsolated({
            getAdapter: name => (name === 'anthropic' ? adapter : null),
            proxyRequest: jest.fn(),
            checkRateLimit: () => false,
          }),
          observer: { record: jest.fn() },
        }).run();

        expect(routed.ok).toBe(true);
        expect(routed.selection.wire_model).toBe(resp.json.wire_model);
        expect(routed.selection.endpoint).toBe(resp.json.endpoint);
        expect(routed.selection.choice.effort).toBe(resp.json.effort);
        expect(routed.selection.fallback_tier).toBe(resp.json.tier);
      } finally {
        await srv.close();
        jest.dontMock('./model-discovery');
        jest.resetModules();
      }
    });
  });

  it('gates native OpenAI Chat Completions selection on the reviewed features.tool_calls fact', async () => {
    const { lookupExactModelProtocolToolCalls } = require('./model-api-mapping');
    const models = ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra'];
    const handlers = makeManagementHandlers({
      adapters: [createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' })],
      cachedModels: { openai: models },
    });
    const srv = await createTestServer(handlers);
    try {
      const body = { provider: 'openai', supported_efforts: ['medium'] };
      const anyChatSupported = models.some(
        id => lookupExactModelProtocolToolCalls(id, 'openai', 'chat-completions') === 'supported',
      );
      const chatOnly = await sendHttpRequest(srv.port, {
        body: { ...body, endpoints: ['/chat/completions'] },
      });
      expect(chatOnly.statusCode).toBe(200);
      if (anyChatSupported) {
        expect(chatOnly.json).toMatchObject({ status: 'selected', provider: 'openai', endpoint: '/chat/completions' });
      } else {
        expect(chatOnly.json).toEqual({ status: 'no_eligible_candidate', provider: 'openai' });
      }

      const responsesAllowed = await sendHttpRequest(srv.port, {
        body: { ...body, endpoints: ['/chat/completions', '/responses'] },
      });
      expect(responsesAllowed.statusCode).toBe(200);
      expect(responsesAllowed.json).toMatchObject({
        status: 'selected',
        provider: 'openai',
        wire_model: 'gpt-6.2-sol',
        endpoint: '/responses',
        effort: 'medium',
      });
    } finally {
      await srv.close();
    }

    // Deterministically verify unsupported/conditional exclusion and supported admission independent of live catalogue values.
    for (const [state, expectedCount] of [['unsupported', 0], ['conditional', 0], ['supported', 1]]) {
      jest.isolateModules(() => {
        const { getModelApiMapping } = require('./model-api-mapping');
        const chatProto = getModelApiMapping().providers.openai.modelProtocols['gpt-6.2-sol']
          .find(item => item.protocol === 'chat_completions');
        chatProto.features = {
          tool_calls: state === 'conditional'
            ? { state, condition: 'reasoning_effort=none' }
            : { state },
        };
        const { buildNormalizedCatalogueSnapshot: isoSnapshot } = require('./routing-catalogue');
        const { selectTierFallbackCandidates: isoSelect } = require('./tier-model-selector');
        const catalogue = isoSnapshot({
          provider: 'openai',
          discoveredModels: ['gpt-6.2-sol'],
          runtimeModels: [],
        });
        const ranked = isoSelect({
          catalogue,
          endpoints: ['/chat/completions'],
          supportedEfforts: ['medium'],
          requiresTools: true,
        });
        expect(ranked).toHaveLength(expectedCount);
        if (expectedCount === 1) {
          expect(ranked[0]).toMatchObject({
            wireModel: 'gpt-6.2-sol',
            endpoint: '/chat/completions',
            effort: 'medium',
          });
        }
      });
    }
  });

  describe('supported_efforts, allow_no_effort, and mode: "optional" handling', () => {
    it.each([null, [], ['max']])(
      'produces omitted-effort choice for mode: "optional" gpt-5.4-mini when supported_efforts is %j and allow_no_effort is true',
      async (supportedEfforts) => {
        const { lookupExactModelProtocolToolCalls } = require('./model-api-mapping');
        const expectedEndpoint = lookupExactModelProtocolToolCalls('gpt-5.4-mini', 'openai', 'chat-completions') === 'supported'
          ? '/chat/completions'
          : '/responses';
        const openaiAdapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
        const handlers = makeManagementHandlers({
          adapters: [openaiAdapter],
          cachedModels: { openai: ['gpt-5.4-mini'] },
          routingModelMetadata: { openai: [{ id: 'gpt-5.4-mini' }] },
        });
        const srv = await createTestServer(handlers);
        try {
          const resp = await sendHttpRequest(srv.port, {
            body: {
              provider: 'openai',
              endpoints: ['/responses', '/chat/completions'],
              candidate_models: null,
              supported_efforts: supportedEfforts,
              allow_no_effort: true,
              effort_override: null,
              objective: 'default',
            },
          });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toEqual({
            status: 'selected',
            provider: 'openai',
            wire_model: 'gpt-5.4-mini',
            endpoint: expectedEndpoint,
            effort: null,
            tier: 'lightweight',
            selection_source: 'tier_fallback',
          });
        } finally {
          await srv.close();
        }
      },
    );

    it('uses /responses for mode: "optional" omitted-effort when caller only speaks /responses or omits endpoints (matching routing fallback)', async () => {
      const openaiAdapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
      const runtimeModels = [{ id: 'gpt-5.4-mini', supportedEndpoints: ['/responses'] }];
      const routed = await runRoutingControllerFallback({
        provider: 'openai',
        adapter: openaiAdapter,
        discoveredModels: ['gpt-5.4-mini'],
        runtimeModels,
        supportedEfforts: ['max'],
      });
      expect(routed.ok).toBe(true);
      expect(routed.selection).toMatchObject({
        provider: 'openai',
        wire_model: 'gpt-5.4-mini',
        endpoint: '/responses',
      });
      expect(routed.selection.choice.effort).toBeUndefined();

      const handlers = makeManagementHandlers({
        adapters: [openaiAdapter],
        cachedModels: { openai: ['gpt-5.4-mini'] },
        routingModelMetadata: { openai: runtimeModels },
      });
      const srv = await createTestServer(handlers);
      try {
        for (const endpoints of [['/responses'], null, undefined]) {
          const body = {
            provider: 'openai',
            supported_efforts: [],
            allow_no_effort: true,
            ...(endpoints !== undefined ? { endpoints } : {}),
          };
          const resp = await sendHttpRequest(srv.port, { body });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toMatchObject({
            status: 'selected',
            wire_model: 'gpt-5.4-mini',
            endpoint: '/responses',
            effort: null,
          });
        }
      } finally {
        await srv.close();
      }
    });

    it('excludes omitted-effort choices and effort-forbidden models when allow_no_effort is false', async () => {
      const openaiAdapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const handlers = makeManagementHandlers({
        adapters: [openaiAdapter, copilotAdapter],
        cachedModels: {
          openai: ['gpt-5.4-mini'],
          copilot: ['claude-haiku-4.5'],
        },
        routingModelMetadata: {
          openai: [{ id: 'gpt-5.4-mini' }],
          copilot: [{ id: 'claude-haiku-4.5', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: [] }],
        },
      });
      const srv = await createTestServer(handlers);
      try {
        const openaiResp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'openai',
            endpoints: ['/responses', '/chat/completions'],
            supported_efforts: [],
            allow_no_effort: false,
          },
        });
        expect(openaiResp.statusCode).toBe(200);
        expect(openaiResp.json).toEqual({ status: 'no_eligible_candidate', provider: 'openai' });

        const copilotResp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/chat/completions'],
            supported_efforts: ['low', 'medium', 'high'],
            allow_no_effort: false,
          },
        });
        expect(copilotResp.statusCode).toBe(200);
        expect(copilotResp.json).toEqual({ status: 'no_eligible_candidate', provider: 'copilot' });
      } finally {
        await srv.close();
      }
    });

    it('does not generate omitted-effort fallback for Copilot effort-advertising models (mode: "unknown")', async () => {
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const handlers = makeManagementHandlers({
        adapters: [copilotAdapter],
        cachedModels: { copilot: ['gpt-6.2-sol'] },
        routingModelMetadata: {
          copilot: [{
            id: 'gpt-6.2-sol',
            supportedEndpoints: ['/responses', '/chat/completions'],
            supportedReasoningEfforts: ['low', 'medium', 'high'],
          }],
        },
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/responses', '/chat/completions'],
            supported_efforts: null,
            allow_no_effort: true,
          },
        });
        expect(resp.statusCode).toBe(200);
        expect(resp.json).toEqual({ status: 'no_eligible_candidate', provider: 'copilot' });
      } finally {
        await srv.close();
      }
    });
  });

  describe('scalar effort_override', () => {
    it('validates effort_override before protocol selection and excludes incompatible models', async () => {
      const openaiAdapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const handlers = makeManagementHandlers({
        adapters: [openaiAdapter, copilotAdapter],
        cachedModels: {
          openai: ['gpt-5.4-mini'],
          copilot: ['claude-haiku-4.5', 'gpt-6.2-sol'],
        },
        routingModelMetadata: {
          openai: [{ id: 'gpt-5.4-mini' }],
          copilot: [
            { id: 'claude-haiku-4.5', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: [] },
            { id: 'gpt-6.2-sol', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
          ],
        },
      });
      const srv = await createTestServer(handlers);
      try {
        // With effort_override: 'high', gpt-5.4-mini prefers /responses over /chat/completions.
        const highResp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'openai',
            endpoints: ['/responses', '/chat/completions'],
            supported_efforts: ['low', 'medium', 'high'],
            allow_no_effort: true,
            effort_override: 'high',
          },
        });
        expect(highResp.statusCode).toBe(200);
        expect(highResp.json).toEqual({
          status: 'selected',
          provider: 'openai',
          wire_model: 'gpt-5.4-mini',
          endpoint: '/responses',
          effort: 'high',
          tier: 'lightweight',
          selection_source: 'tier_fallback',
        });

        // Override outside supported_efforts returns no_eligible_candidate (no omitted-effort fallback).
        const unsupportedOverride = await sendHttpRequest(srv.port, {
          body: {
            provider: 'openai',
            endpoints: ['/responses', '/chat/completions'],
            supported_efforts: ['low', 'medium'],
            allow_no_effort: true,
            effort_override: 'high',
          },
        });
        expect(unsupportedOverride.statusCode).toBe(200);
        expect(unsupportedOverride.json).toEqual({ status: 'no_eligible_candidate', provider: 'openai' });

        // Effort-unaware caller with explicit effort_override cannot select a model.
        const unawareOverride = await sendHttpRequest(srv.port, {
          body: {
            provider: 'openai',
            endpoints: ['/responses', '/chat/completions'],
            supported_efforts: [],
            allow_no_effort: true,
            effort_override: 'high',
          },
        });
        expect(unawareOverride.statusCode).toBe(200);
        expect(unawareOverride.json).toEqual({ status: 'no_eligible_candidate', provider: 'openai' });

        // Override unsupported by model does not fall back to omitted effort even for mode: "optional".
        const modelUnsupported = await sendHttpRequest(srv.port, {
          body: {
            provider: 'openai',
            endpoints: ['/responses', '/chat/completions'],
            supported_efforts: ['max'],
            allow_no_effort: true,
            effort_override: 'max',
          },
        });
        expect(modelUnsupported.statusCode).toBe(200);
        expect(modelUnsupported.json).toEqual({ status: 'no_eligible_candidate', provider: 'openai' });

        // Effort-forbidden model is excluded when effort_override is requested.
        const forbiddenExcluded = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/chat/completions'],
            supported_efforts: ['low', 'medium', 'high'],
            allow_no_effort: true,
            effort_override: 'high',
          },
        });
        expect(forbiddenExcluded.statusCode).toBe(200);
        expect(forbiddenExcluded.json).toEqual({ status: 'no_eligible_candidate', provider: 'copilot' });
      } finally {
        await srv.close();
      }
    });
  });

  describe('candidate_models narrowing, policy intersection, and preflight guards', () => {
    it('intersects candidate_models with server policy without ever widening server policy', async () => {
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const handlers = makeManagementHandlers({
        adapters: [copilotAdapter],
        cachedModels: { copilot: ['gpt-6.2-sol', 'claude-sonnet-4.6', 'claude-opus-4.6'] },
        routingModelMetadata: {
          copilot: [
            { id: 'gpt-6.2-sol', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
            { id: 'claude-sonnet-4.6', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
            { id: 'claude-opus-4.6', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
          ],
        },
        modelPolicy: {
          allowedModels: ['claude-*', 'gpt-*'],
          disallowedModels: ['*opus*'],
        },
      });
      const srv = await createTestServer(handlers);
      try {
        // Narrow to claude-*: picks claude-sonnet-4.6 (opus still blocked by server denylist).
        const narrowed = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/responses', '/chat/completions'],
            candidate_models: ['claude-*'],
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'robust',
          },
        });
        expect(narrowed.statusCode).toBe(200);
        expect(narrowed.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-sonnet-4.6',
          endpoint: '/chat/completions',
          effort: 'medium',
        });

        // Attempting to widen policy via candidate_models: ['*opus*'] fails cleanly.
        const widenAttempt = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/responses', '/chat/completions'],
            candidate_models: ['*opus*'],
            supported_efforts: ['low', 'medium', 'high'],
          },
        });
        expect(widenAttempt.statusCode).toBe(200);
        expect(widenAttempt.json).toEqual({ status: 'no_eligible_candidate', provider: 'copilot' });
      } finally {
        await srv.close();
      }
    });

    it('respects max-model-multiplier cap, verified pricing under AWF_MAX_AI_CREDITS, and returns full guarded ranked list internally without triggering live dispatch guards', () => {
      process.env.AWF_MAX_MODEL_MULTIPLIER = '1.5';
      process.env.AWF_MODEL_MULTIPLIERS = JSON.stringify({
        'gpt-6.2-sol': 3,
        'claude-sonnet-4.6': 1,
        'unpriced-custom-model': 1,
      });
      process.env.AWF_MAX_AI_CREDITS = '10';
      // Trip live run-wide guards to prove static selection never invokes live dispatch guards.
      process.env.AWF_MAX_RUNS = '1';
      applyMaxRunsInvocation();
      applyMaxRunsInvocation();
      applyAiCreditsUsage({ input_tokens: 10_000_000, output_tokens: 10_000_000 }, 'claude-sonnet-4.6', 'copilot');

      const snapshot = buildNormalizedCatalogueSnapshot({
        provider: 'copilot',
        discoveredModels: ['gpt-6.2-sol', 'unpriced-custom-model', 'claude-sonnet-4.6', 'claude-haiku-4.5'],
        runtimeModels: [
          {
            id: 'gpt-6.2-sol',
            supportedEndpoints: ['/responses'],
            supportedReasoningEfforts: ['low', 'medium', 'high'],
            pricing: { default: { input: 3, output: 15, cachedInput: 0.3, cacheWrite: 3.75 } },
          },
          {
            id: 'unpriced-custom-model',
            supportedEndpoints: ['/responses'],
            supportedReasoningEfforts: ['medium'],
          },
          {
            id: 'claude-sonnet-4.6',
            supportedEndpoints: ['/chat/completions'],
            supportedReasoningEfforts: ['low', 'medium', 'high'],
          },
          {
            id: 'claude-haiku-4.5',
            supportedEndpoints: ['/chat/completions'],
            supportedReasoningEfforts: [],
          },
        ],
      });

      const codingTiers = {
        'gpt-6-2-sol': { tier: 'standard', releaseDate: '2026-11-01' },
        'unpriced-custom-model': { tier: 'standard', releaseDate: '2026-10-15' },
        'claude-sonnet-4-6': { tier: 'standard', releaseDate: '2026-10-01' },
        'claude-haiku-4-5': { tier: 'lightweight', releaseDate: '2025-10-15' },
      };

      const candidates = selectTierFallbackCandidates({
        catalogue: snapshot,
        endpoints: ['/responses', '/chat/completions'],
        supportedEfforts: ['low', 'medium', 'high'],
        allowNoEffort: true,
        allowEmptySupportedEfforts: true,
        codingTiers,
        pricingCatalogue: null,
        runtimeCatalog: { copilot: [] },
      });

      // gpt-6.2-sol vetoed by multiplier cap (3 > 1.5); unpriced-custom-model vetoed under AWF_MAX_AI_CREDITS (no median estimate).
      // Full guarded ranked list retains both remaining verified candidates for intra-pool retry callers.
      expect(candidates.map(entry => ({
        wireModel: entry.wireModel,
        endpoint: entry.endpoint,
        effort: entry.effort,
        tier: entry.tier,
      }))).toEqual([
        { wireModel: 'claude-sonnet-4.6', endpoint: '/chat/completions', effort: 'medium', tier: 'standard' },
        { wireModel: 'claude-haiku-4.5', endpoint: '/chat/completions', effort: null, tier: 'lightweight' },
      ]);
      // Read-only selection must not trip pricingFailure on accounting state.
      expect(checkModelPricing(null)).toBeNull();
    });

    it('rejects default/fallback pricing sources and preserves tiny positive AWF_MAX_AI_CREDITS limits (1e-350)', async () => {
      process.env.AWF_MAX_AI_CREDITS = '1e-350';
      process.env.AWF_DEFAULT_AI_CREDITS_PRICING = JSON.stringify({ input: 3, output: 15 });

      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const discoveredModels = ['unpriced-default-only', 'partial-default-filled', 'claude-sonnet-4.6'];
      const runtimeModels = [
        { id: 'unpriced-default-only', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['medium'] },
        { id: 'partial-default-filled', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['medium'] },
        { id: 'claude-sonnet-4.6', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: ['medium'] },
      ];
      const runtimeCatalog = {
        copilot: [
          {
            id: 'partial-default-filled',
            // Missing cachedInput/cacheWrite causes the pricing resolver to fill components from configured_default.
            pricing: { default: { input: 2, output: 8 } },
          },
        ],
      };
      const codingTiers = {
        'unpriced-default-only': { tier: 'standard', releaseDate: '2026-11-20' },
        'partial-default-filled': { tier: 'standard', releaseDate: '2026-11-10' },
        'claude-sonnet-4-6': { tier: 'standard', releaseDate: '2026-10-01' },
      };

      const snapshot = buildNormalizedCatalogueSnapshot({
        provider: 'copilot',
        discoveredModels,
        runtimeModels,
      });

      const candidates = selectTierFallbackCandidates({
        catalogue: snapshot,
        endpoints: ['/responses', '/chat/completions'],
        supportedEfforts: ['medium'],
        allowEmptySupportedEfforts: true,
        codingTiers,
        pricingCatalogue: null,
        runtimeCatalog,
      });
      expect(candidates.map(entry => entry.wireModel)).toEqual(['claude-sonnet-4.6']);

      // Verify routing-provider-executor.js shares the exact same tiny-budget and default-pricing rejection.
      const executor = createRoutingProviderExecutor({
        getAdapter: name => (name === 'copilot' ? copilotAdapter : null),
        proxyRequest: jest.fn(),
        checkRateLimit: () => false,
        getGuardChecks: () => [],
      });
      expect(() => executor.checkBeforePrimary({
        selection: { provider: 'copilot', wire_model: 'unpriced-default-only', selection_source: 'fallback' },
        awfCatalogue: null,
      })).toThrow(/verified pricing/i);
      expect(() => executor.checkBeforePrimary({
        selection: { provider: 'copilot', wire_model: 'claude-sonnet-4.6', selection_source: 'fallback' },
        awfCatalogue: null,
      })).not.toThrow();

      // Out-of-range AWF_MAX_AI_CREDITS (1e-999) must fail read-only selection without
      // latching global pricingFailure once config is corrected.
      process.env.AWF_MAX_AI_CREDITS = '1e-999';
      expect(selectTierFallbackCandidates({
        catalogue: snapshot,
        endpoints: ['/chat/completions'],
        supportedEfforts: ['medium'],
        allowEmptySupportedEfforts: true,
        pricingCatalogue: null,
        runtimeCatalog: { copilot: [] },
      })).toEqual([]);
      delete process.env.AWF_MAX_AI_CREDITS;
      delete process.env.AWF_DEFAULT_AI_CREDITS_PRICING;
      expect(checkModelPricing(null)).toBeNull();
      expect(selectTierFallbackCandidates({
        catalogue: snapshot,
        endpoints: ['/chat/completions'],
        supportedEfforts: ['medium'],
        allowEmptySupportedEfforts: true,
        pricingCatalogue: null,
        runtimeCatalog: { copilot: [] },
      }).map(entry => entry.wireModel)).toEqual(['claude-sonnet-4.6']);
    });

    it('vetoes models with invalid runtime tariffs without mutating pricing failure state, and honors an already latched pricingFailure', async () => {
      const snapshot = buildNormalizedCatalogueSnapshot({
        provider: 'copilot',
        discoveredModels: ['gpt-6.2-sol', 'claude-sonnet-4.6'],
        runtimeModels: [
          {
            id: 'gpt-6.2-sol',
            supportedEndpoints: ['/responses'],
            supportedReasoningEfforts: ['medium'],
          },
          {
            id: 'claude-sonnet-4.6',
            supportedEndpoints: ['/chat/completions'],
            supportedReasoningEfforts: ['medium'],
          },
        ],
      });

      const candidates = selectTierFallbackCandidates({
        catalogue: snapshot,
        endpoints: ['/responses', '/chat/completions'],
        supportedEfforts: ['medium'],
        allowEmptySupportedEfforts: true,
        pricingCatalogue: null,
        runtimeCatalog: {
          copilot: [{ id: 'gpt-6.2-sol', pricingError: true }],
        },
      });

      expect(candidates).toHaveLength(1);
      expect(candidates[0].wireModel).toBe('claude-sonnet-4.6');
      expect(checkModelPricing(null)).toBeNull();
      expect(() => getAiCreditsReflectState()).not.toThrow();

      // Latch pricingFailure via a non-quiet accounting failure and verify both
      // routing-controller.js fallback and POST /select-model reject candidates.
      expect(() => resolveModelPricing('gpt-6.2-sol', undefined, 'copilot', 0, {
        runtimeCatalog: { copilot: [{ id: 'gpt-6.2-sol', pricingError: true }] },
      })).toThrow(/pricing resolution failed/i);
      expect(checkModelPricing(null)).toMatchObject({ error: { type: 'pricing_resolution_error' } });

      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const discoveredModels = ['claude-sonnet-4.6'];
      const runtimeModels = [{
        id: 'claude-sonnet-4.6',
        supportedEndpoints: ['/chat/completions'],
        supportedReasoningEfforts: ['medium'],
      }];
      const routed = await runRoutingControllerFallback({
        provider: 'copilot',
        adapter: copilotAdapter,
        discoveredModels,
        runtimeModels,
        endpoints: ['/chat/completions'],
        supportedEfforts: ['medium'],
      });
      expect(routed.ok).toBe(false);
      expect(routed.failure.code).toBe('pricing_resolution_error');

      const handlers = makeManagementHandlers({
        adapters: [copilotAdapter],
        cachedModels: { copilot: discoveredModels },
        routingModelMetadata: { copilot: runtimeModels },
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/chat/completions'],
            supported_efforts: ['medium'],
          },
        });
        expect(resp.statusCode).toBe(200);
        expect(resp.json).toEqual({ status: 'no_eligible_candidate', provider: 'copilot' });
        expect(checkModelPricing(null)).toMatchObject({ error: { type: 'pricing_resolution_error' } });
      } finally {
        await srv.close();
      }
    });

    it('normalizes large catalogues in linear time and reuses cached snapshots until discovery replaces them', async () => {
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const discovered = Array.from({ length: 300 }, (_, i) => `custom-model-${i}`);
      discovered.push('gpt-6.2-sol');
      let idReads = 0;
      const runtime = discovered.map(id => ({
        get id() { idReads += 1; return id; },
        supportedEndpoints: ['/responses'],
        supportedReasoningEfforts: ['low', 'medium', 'high'],
      }));
      let activeDiscovered = discovered;
      let activeRuntime = runtime;
      const handlers = makeManagementHandlers({
        adapters: [copilotAdapter],
        cachedModels: { get copilot() { return activeDiscovered; } },
        routingModelMetadata: { get copilot() { return activeRuntime; } },
      });
      const srv = await createTestServer(handlers);
      try {
        const first = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/responses'],
            candidate_models: ['gpt-6.2-sol'],
            supported_efforts: ['medium'],
          },
        });
        expect(first.statusCode).toBe(200);
        expect(first.json.wire_model).toBe('gpt-6.2-sol');
        expect(idReads).toBeGreaterThanOrEqual(runtime.length);
        expect(idReads).toBeLessThanOrEqual(runtime.length * 10);

        const readsAfterFirst = idReads;
        const second = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/responses'],
            candidate_models: ['gpt-6.2-sol'],
            supported_efforts: ['medium'],
          },
        });
        expect(second.statusCode).toBe(200);
        expect(second.json.wire_model).toBe('gpt-6.2-sol');
        expect(idReads).toBe(readsAfterFirst);

        // Replacing the snapshot arrays invalidates the cached normalized snapshot.
        activeDiscovered = ['claude-haiku-4.5'];
        activeRuntime = [{
          id: 'claude-haiku-4.5',
          supportedEndpoints: ['/chat/completions'],
          supportedReasoningEfforts: [],
        }];
        const updated = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['medium'],
          },
        });
        expect(updated.statusCode).toBe(200);
        expect(updated.json.wire_model).toBe('claude-haiku-4.5');
      } finally {
        await srv.close();
      }
    });
  });

  describe('HTTP contract: /reflect discovery, schema bounds, unsupported_provider, and readiness states', () => {
    it('advertises /select-model and only configured native/Copilot providers in /reflect', async () => {
      const copilotNative = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const openaiCustom = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test', OPENAI_API_TARGET: 'custom.openai.example' });
      const anthropicNative = createAnthropicAdapter({ ANTHROPIC_API_KEY: 'sk-ant-test' });
      const gemini = createGeminiAdapter({ GEMINI_API_KEY: 'gem-test' });

      const handlers = makeManagementHandlers({
        adapters: [openaiCustom, anthropicNative, copilotNative, gemini],
      });
      const srv = await createTestServer(handlers);
      try {
        const reflect = await sendHttpRequest(srv.port, { method: 'GET', path: '/reflect' });
        expect(reflect.statusCode).toBe(200);
        expect(reflect.json.model_selector).toEqual({
          endpoint: '/select-model',
          method: 'POST',
          supported_providers: ['copilot', 'anthropic', 'gemini'],
        });
      } finally {
        await srv.close();
      }
    });

    it('advertises configured native OIDC providers before token readiness and awaits startup pricing catalogue load', async () => {
      const openaiOidc = createOpenAIAdapter({
        AWF_AUTH_TYPE: 'github-oidc',
        AWF_AUTH_PROVIDER: 'openai',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.example/oidc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-token',
        AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID: 'idp_test',
        AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID: 'sa_test',
      });
      const azureOidc = createOpenAIAdapter({
        AWF_AUTH_TYPE: 'github-oidc',
        AWF_AUTH_PROVIDER: 'azure',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.example/oidc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-token',
        AWF_AUTH_AZURE_TENANT_ID: 'tenant',
        AWF_AUTH_AZURE_CLIENT_ID: 'client',
        OPENAI_API_TARGET: 'resource.openai.azure.com',
      });
      try {
        expect(openaiOidc.isEnabled()).toBe(false);
        expect(openaiOidc.getOidcProvider()).not.toBeNull();

        let releasePricingCatalogue;
        const pricingCatalogueGate = new Promise(resolve => { releasePricingCatalogue = resolve; });
        const waitForPricingCatalogue = jest.fn(() => pricingCatalogueGate);
        const waitForProviderDiscovery = jest.fn(async () => 'ready');

        const handlers = makeManagementHandlers({
          adapters: [openaiOidc],
          cachedModels: { openai: ['gpt-5.4'] },
          routingModelMetadata: { openai: [{ id: 'gpt-5.4' }] },
          discoveryStates: { openai: 'pending' },
          waitForProviderDiscovery,
          waitForPricingCatalogue,
        });
        const srv = await createTestServer(handlers);
        try {
          const reflect = await sendHttpRequest(srv.port, { method: 'GET', path: '/reflect' });
          expect(reflect.statusCode).toBe(200);
          expect(reflect.json.model_selector.supported_providers).toEqual(['openai']);

          const selectPromise = sendHttpRequest(srv.port, {
            body: {
              provider: 'openai',
              endpoints: ['/responses'],
              supported_efforts: ['medium'],
            },
          });
          await new Promise(resolve => setTimeout(resolve, 20));
          expect(waitForProviderDiscovery).toHaveBeenCalledWith('openai', 50);
          expect(waitForPricingCatalogue).toHaveBeenCalledTimes(1);

          releasePricingCatalogue();
          const resp = await selectPromise;
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toMatchObject({
            status: 'selected',
            provider: 'openai',
            wire_model: 'gpt-5.4',
            endpoint: '/responses',
            effort: 'medium',
          });
        } finally {
          await srv.close();
        }

        // Custom-host Azure OIDC must still be excluded from /reflect and return unsupported_provider.
        const azureHandlers = makeManagementHandlers({ adapters: [azureOidc] });
        const azureSrv = await createTestServer(azureHandlers);
        try {
          const reflect = await sendHttpRequest(azureSrv.port, { method: 'GET', path: '/reflect' });
          expect(reflect.json.model_selector.supported_providers).toEqual([]);
          const resp = await sendHttpRequest(azureSrv.port, {
            body: { provider: 'openai', supported_efforts: ['medium'] },
          });
          expect(resp.json).toEqual({ status: 'unsupported_provider', provider: 'openai' });
        } finally {
          await azureSrv.close();
        }
      } finally {
        openaiOidc.getOidcProvider()?.shutdown();
        azureOidc.getOidcProvider()?.shutdown();
      }
    });

    it('returns unsupported_provider for custom hosts, Copilot BYOK, custom Gemini/basePath/OIDC, Vertex, Foundry, and unconfigured providers without inheriting native facts', async () => {
      const openaiCustom = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test', OPENAI_API_TARGET: 'custom.openai.example' });
      const anthropicCustom = createAnthropicAdapter({ ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_API_TARGET: 'claude.internal.example' });
      const copilotByok = createCopilotAdapter({ COPILOT_PROVIDER_API_KEY: 'byok-key', COPILOT_PROVIDER_BASE_URL: 'https://foundry.example/openai/v1' });
      const geminiCustom = createGeminiAdapter({ GEMINI_API_KEY: 'gem-test', GEMINI_API_TARGET: 'custom.gemini.example' });
      const vertex = createVertexAdapter({ GOOGLE_API_KEY: 'vertex-key' });
      const foundry = createFoundryAdapter({ FOUNDRY_API_KEY: 'foundry-key', FOUNDRY_API_TARGET: 'resource.services.ai.azure.com' });

      const waitSpy = jest.fn(async () => 'ready');
      const handlers = makeManagementHandlers({
        adapters: [openaiCustom, anthropicCustom, copilotByok, geminiCustom, vertex, foundry],
        cachedModels: {
          openai: ['gpt-5.4'],
          anthropic: ['claude-sonnet-4-6'],
          copilot: ['gpt-6.2-sol'],
          gemini: ['gemini-4-neon'],
          vertex: ['gemini-4-neon'],
          foundry: ['gpt-5.4'],
        },
        discoveryStates: { openai: 'ready', anthropic: 'ready', copilot: 'ready', gemini: 'ready', vertex: 'ready', foundry: 'ready' },
        waitForProviderDiscovery: waitSpy,
      });
      const srv = await createTestServer(handlers);
      try {
        for (const provider of ['openai', 'anthropic', 'copilot', 'gemini', 'vertex', 'foundry', 'custom']) {
          const resp = await sendHttpRequest(srv.port, {
            body: {
              provider,
              endpoints: ['/responses', '/chat/completions', '/v1/messages', '/v1beta/models/:generateContent'],
              supported_efforts: ['low', 'medium', 'high'],
            },
          });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toEqual({ status: 'unsupported_provider', provider });
        }
        expect(waitSpy).not.toHaveBeenCalled();
      } finally {
        await srv.close();
      }

      // Custom Gemini basePath, HTTP scheme, and GCP OIDC must also be excluded.
      const geminiWithBasePath = createGeminiAdapter({ GEMINI_API_KEY: 'gem-test', GEMINI_API_BASE_PATH: '/custom' });
      const geminiHttp = createGeminiAdapter({ GEMINI_API_KEY: 'gem-test', GEMINI_API_TARGET: 'http://generativelanguage.googleapis.com' });
      const geminiOidc = createGeminiAdapter({
        AWF_AUTH_TYPE: 'github-oidc',
        AWF_AUTH_PROVIDER: 'gcp',
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.example/oidc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'oidc-token',
        AWF_AUTH_GCP_WORKLOAD_IDENTITY_PROVIDER: 'projects/123/locations/global/workloadIdentityPools/p/providers/g',
        AWF_AUTH_GCP_SERVICE_ACCOUNT: 'sa@project.iam.gserviceaccount.com',
      });
      try {
        for (const adapter of [geminiWithBasePath, geminiHttp, geminiOidc]) {
          const altSrv = await createTestServer(makeManagementHandlers({
            adapters: [adapter],
            cachedModels: { gemini: ['gemini-4-neon'] },
            discoveryStates: { gemini: 'ready' },
          }));
          try {
            const reflect = await sendHttpRequest(altSrv.port, { method: 'GET', path: '/reflect' });
            expect(reflect.json.model_selector.supported_providers).toEqual([]);
            const geminiEndpoint = reflect.json.endpoints.find(endpoint => endpoint.provider === 'gemini');
            expect(geminiEndpoint.routing_models).toEqual([
              expect.objectContaining({
                model_id: 'gemini-4-neon',
                supported_endpoints: [],
                supported_reasoning_efforts: null,
                candidate_metadata_complete: false,
              }),
            ]);
            const resp = await sendHttpRequest(altSrv.port, {
              body: { provider: 'gemini', supported_efforts: ['medium'] },
            });
            expect(resp.json).toEqual({ status: 'unsupported_provider', provider: 'gemini' });
          } finally {
            await altSrv.close();
          }
        }
      } finally {
        geminiOidc.getOidcProvider()?.shutdown();
      }
    });

    it('returns catalog_unavailable when discovery is failed or stays pending past bounded wait, and no_eligible_candidate when ready-but-empty', async () => {
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const openaiAdapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
      const anthropicAdapter = createAnthropicAdapter({ ANTHROPIC_API_KEY: 'sk-ant-test' });
      const waitSpy = jest.fn(async provider => (provider === 'openai' ? 'pending' : 'failed'));

      const handlers = makeManagementHandlers({
        adapters: [copilotAdapter, openaiAdapter, anthropicAdapter],
        cachedModels: { copilot: null, openai: null, anthropic: [] },
        discoveryStates: { copilot: 'failed', openai: 'pending', anthropic: 'ready' },
        waitForProviderDiscovery: waitSpy,
        selectModelDiscoveryWaitMs: 25,
      });
      const srv = await createTestServer(handlers);
      try {
        const failedResp = await sendHttpRequest(srv.port, {
          body: { provider: 'copilot', supported_efforts: ['medium'] },
        });
        expect(failedResp.statusCode).toBe(200);
        expect(failedResp.json).toEqual({
          status: 'catalog_unavailable',
          provider: 'copilot',
          discovery_state: 'failed',
        });

        const pendingResp = await sendHttpRequest(srv.port, {
          body: { provider: 'openai', supported_efforts: ['medium'] },
        });
        expect(pendingResp.statusCode).toBe(200);
        expect(pendingResp.json).toEqual({
          status: 'catalog_unavailable',
          provider: 'openai',
          discovery_state: 'pending',
        });
        expect(waitSpy).toHaveBeenCalledWith('openai', 25);

        const readyEmptyResp = await sendHttpRequest(srv.port, {
          body: { provider: 'anthropic', supported_efforts: ['medium'] },
        });
        expect(readyEmptyResp.statusCode).toBe(200);
        expect(readyEmptyResp.json).toEqual({
          status: 'no_eligible_candidate',
          provider: 'anthropic',
        });
      } finally {
        await srv.close();
      }
    });

    it('enforces closed JSON schema, pattern caps, method check, body size cap, and read timeout', async () => {
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const handlers = makeManagementHandlers({
        adapters: [copilotAdapter],
        selectModelMaxBodyBytes: 512,
        selectModelBodyReadTimeoutMs: 50,
      });
      const srv = await createTestServer(handlers);
      try {
        // Non-POST method -> 405
        const getResp = await sendHttpRequest(srv.port, { method: 'GET', path: '/select-model' });
        expect(getResp.statusCode).toBe(405);
        expect(getResp.headers.allow).toBe('POST');

        // Malformed JSON -> 400
        const badJson = await sendHttpRequest(srv.port, { body: '{not-json' });
        expect(badJson.statusCode).toBe(400);

        // Closed schema & validation errors -> 400
        const invalidBodies = [
          null,
          [],
          {},
          { provider: 'copilot' }, // missing required supported_efforts
          { supported_efforts: [] }, // missing required provider
          { provider: ' copilot ', supported_efforts: [] },
          { provider: 'copilot', supported_efforts: [], family: 'claude' }, // unknown field
          { provider: 'copilot', supported_efforts: [], requires_codex: true }, // unknown field
          { provider: 'copilot', supported_efforts: ['ultra'] },
          { provider: 'copilot', supported_efforts: ['low', 'low'] },
          { provider: 'copilot', supported_efforts: 'medium' },
          { provider: 'copilot', supported_efforts: [], endpoints: [] },
          { provider: 'copilot', supported_efforts: [], endpoints: ['/unknown'] },
          { provider: 'copilot', supported_efforts: [], endpoints: ['/responses', '/responses'] },
          { provider: 'copilot', supported_efforts: [], candidate_models: [] },
          { provider: 'copilot', supported_efforts: [], candidate_models: ['${{ inputs.model }}'] },
          { provider: 'copilot', supported_efforts: [], allow_no_effort: 'true' },
          { provider: 'copilot', supported_efforts: [], effort_override: 'ultra' },
          { provider: 'copilot', supported_efforts: [], effort_override: ['high'] },
          { provider: 'copilot', supported_efforts: [], objective: 'fastest' },
        ];
        for (const invalid of invalidBodies) {
          const resp = await sendHttpRequest(srv.port, { body: invalid });
          expect(resp.statusCode).toBe(400);
          expect(resp.json.error.type).toBe('invalid_request_error');
        }

        // Pattern count and length caps (tested via validateSelectModelRequest directly since 65 patterns exceed 512B test cap)
        expect(() => validateSelectModelRequest({
          provider: 'copilot',
          supported_efforts: [],
          candidate_models: Array.from({ length: MAX_CANDIDATE_MODEL_PATTERNS + 1 }, (_, i) => `m-${i}`),
        })).toThrow(/at most/);
        expect(() => validateSelectModelRequest({
          provider: 'copilot',
          supported_efforts: [],
          candidate_models: ['a'.repeat(MAX_CANDIDATE_MODEL_PATTERN_LENGTH + 1)],
        })).toThrow(/at most/);

        // Body size limit via declared Content-Length -> 413 with Connection: close and closed socket
        const declaredOversized = await new Promise((resolve, reject) => {
          const socket = net.connect(srv.port, '127.0.0.1', () => {
            socket.write(
              'POST /select-model HTTP/1.1\r\n' +
              'Host: 127.0.0.1\r\n' +
              'Connection: keep-alive\r\n' +
              'Content-Type: application/json\r\n' +
              'Content-Length: 4096\r\n\r\n' +
              '{"provider":"copilot"',
            );
          });
          let raw = '';
          socket.on('data', chunk => { raw += chunk.toString('utf8'); });
          socket.on('error', reject);
          socket.on('close', () => resolve(raw));
        });
        expect(declaredOversized).toMatch(/^HTTP\/1\.1 413 /);
        expect(declaredOversized.toLowerCase()).toContain('connection: close');
        expect(declaredOversized).toContain('payload_too_large');

        // Body size limit via chunked transfer (no Content-Length) -> 413 with Connection: close
        const chunkedOversized = await new Promise((resolve, reject) => {
          const req = http.request({
            hostname: '127.0.0.1',
            port: srv.port,
            path: '/select-model',
            method: 'POST',
            headers: { 'Transfer-Encoding': 'chunked', 'Content-Type': 'application/json' },
          }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({
              statusCode: res.statusCode,
              headers: res.headers,
              json: JSON.parse(Buffer.concat(chunks).toString('utf8')),
            }));
          });
          req.on('error', () => {
            // Socket close after 413 while client finishes writing is expected.
          });
          req.write('{"provider":"copilot","supported_efforts":[],"candidate_models":["');
          req.write('x'.repeat(600));
          req.end('"]}');
        });
        expect(chunkedOversized.statusCode).toBe(413);
        expect(chunkedOversized.headers.connection).toBe('close');
        expect(chunkedOversized.json.error.type).toBe('payload_too_large');

        // Body read timeout over real HTTP keep-alive socket -> 408 with Connection: close and closed socket
        const stalledTimeout = await new Promise((resolve, reject) => {
          const socket = net.connect(srv.port, '127.0.0.1', () => {
            socket.write(
              'POST /select-model HTTP/1.1\r\n' +
              'Host: 127.0.0.1\r\n' +
              'Connection: keep-alive\r\n' +
              'Content-Type: application/json\r\n' +
              'Content-Length: 64\r\n\r\n' +
              '{"provider":"copilot"',
            );
          });
          let raw = '';
          socket.on('data', chunk => { raw += chunk.toString('utf8'); });
          socket.on('error', reject);
          socket.on('close', () => resolve(raw));
        });
        expect(stalledTimeout).toMatch(/^HTTP\/1\.1 408 /);
        expect(stalledTimeout.toLowerCase()).toContain('connection: close');
        expect(stalledTimeout).toContain('request_timeout');
      } finally {
        await srv.close();
      }
    });
  });

  describe('native Gemini tier selection', () => {
    it('selects a tool-capable Gemini model on the local catalogue/protocol fixture and excludes models lacking verified tool support or compatible thinking', () => {
      const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-gemini-selector-fixture-'));
      const previousPath = process.env.AWF_MODEL_API_MAPPING_PATH;
      try {
        const mappingFile = path.join(temp, 'model-api-mapping.json');
        fs.writeFileSync(mappingFile, JSON.stringify({
          lastUpdated: '2026-11-30T21:00:00Z',
          providers: {
            gemini: {
              endpoints: { generate_content: { path: '/v1beta/models/{model}:generateContent' } },
              modelProtocols: {
                'gemini-fixture-no-tools': [{
                  protocol: 'generate_content',
                  support: { state: 'supported' },
                  features: { tool_calls: { state: 'unsupported' } },
                }],
                'gemini-fixture-unverified-tools': [{
                  protocol: 'generate_content',
                  support: { state: 'supported' },
                }],
                'gemini-fixture-no-xhigh': [{
                  protocol: 'generate_content',
                  support: { state: 'supported' },
                  features: { tool_calls: { state: 'supported' } },
                }],
                'gemini-fixture-capable': [{
                  protocol: 'generate_content',
                  support: { state: 'supported' },
                  features: { tool_calls: { state: 'supported' } },
                }],
              },
              models: [
                {
                  family: 'gemini-fixture-no-tools',
                  patterns: ['gemini-fixture-no-tools'],
                  routingPatterns: ['gemini-fixture-no-tools'],
                  endpoints: ['generate_content'],
                  routing: { reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], reasoningMode: 'optional', defaultEffort: 'high', contextWindowTokens: 1_048_576 },
                },
                {
                  family: 'gemini-fixture-unverified-tools',
                  patterns: ['gemini-fixture-unverified-tools'],
                  routingPatterns: ['gemini-fixture-unverified-tools'],
                  endpoints: ['generate_content'],
                  routing: { reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], reasoningMode: 'optional', defaultEffort: 'high', contextWindowTokens: 1_048_576 },
                },
                {
                  family: 'gemini-fixture-no-xhigh',
                  patterns: ['gemini-fixture-no-xhigh'],
                  routingPatterns: ['gemini-fixture-no-xhigh'],
                  endpoints: ['generate_content'],
                  routing: { reasoningEfforts: ['low', 'medium', 'high'], reasoningMode: 'optional', defaultEffort: 'medium', contextWindowTokens: 1_048_576 },
                },
                {
                  family: 'gemini-fixture-capable',
                  patterns: ['gemini-fixture-capable'],
                  routingPatterns: ['gemini-fixture-capable'],
                  endpoints: ['generate_content'],
                  routing: { reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], reasoningMode: 'optional', defaultEffort: 'high', contextWindowTokens: 1_048_576 },
                },
              ],
            },
          },
        }));
        process.env.AWF_MODEL_API_MAPPING_PATH = mappingFile;
        jest.isolateModules(() => {
          const { buildNormalizedCatalogueSnapshot: isoSnapshot } = require('./routing-catalogue');
          const { selectTierFallbackCandidates: isoSelect } = require('./tier-model-selector');
          const { buildRoutingModelMetadata: isoReflectModels } = require('./management/reflection');
          const codingTiers = {
            'gemini-fixture-no-tools': { tier: 'standard', releaseDate: '2026-11-29' },
            'gemini-fixture-unverified-tools': { tier: 'standard', releaseDate: '2026-11-28' },
            'gemini-fixture-no-xhigh': { tier: 'standard', releaseDate: '2026-11-27' },
            'gemini-fixture-capable': { tier: 'premium', releaseDate: '2026-11-26' },
          };
          const snapshot = isoSnapshot({
            provider: 'gemini',
            discoveredModels: [
              'gemini-fixture-no-tools',
              'gemini-fixture-unverified-tools',
              'gemini-fixture-no-xhigh',
              'gemini-fixture-capable',
            ],
            runtimeModels: [],
          });

          // /reflect candidate_metadata_complete matches tool_calls gating for native Gemini.
          const reflected = isoReflectModels(
            'gemini',
            ['gemini-fixture-no-tools', 'gemini-fixture-unverified-tools', 'gemini-fixture-no-xhigh', 'gemini-fixture-capable'],
            [],
            { provider: 'gemini', channel: 'native-api' },
          );
          expect(reflected.map(item => [item.model_id, item.candidate_metadata_complete])).toEqual([
            ['gemini-fixture-no-tools', false],
            ['gemini-fixture-unverified-tools', false],
            ['gemini-fixture-no-xhigh', true],
            ['gemini-fixture-capable', true],
          ]);

          // Default tool-using selection skips no-tools and unverified-tools even though their tier/date are higher.
          const defaultSelected = isoSelect({
            catalogue: snapshot,
            endpoints: ['/v1beta/models/:generateContent'],
            supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
            allowSelectorEndpoints: true,
            requiresTools: true,
            codingTiers,
            pricingCatalogue: null,
            runtimeCatalog: { gemini: [] },
          });
          expect(defaultSelected.map(entry => ({
            wireModel: entry.wireModel,
            endpoint: entry.endpoint,
            effort: entry.effort,
          }))).toEqual([
            { wireModel: 'gemini-fixture-no-xhigh', endpoint: '/v1beta/models/:generateContent', effort: 'medium' },
            { wireModel: 'gemini-fixture-capable', endpoint: '/v1beta/models/:generateContent', effort: 'medium' },
          ]);

          // Requiring xhigh excludes gemini-fixture-no-xhigh and selects gemini-fixture-capable.
          const xhighSelected = isoSelect({
            catalogue: snapshot,
            endpoints: ['/v1beta/models/:generateContent'],
            supportedEfforts: ['xhigh'],
            allowNoEffort: false,
            effortOverride: 'xhigh',
            allowSelectorEndpoints: true,
            requiresTools: true,
            codingTiers,
            pricingCatalogue: null,
            runtimeCatalog: { gemini: [] },
          });
          expect(xhighSelected.map(entry => ({
            wireModel: entry.wireModel,
            endpoint: entry.endpoint,
            effort: entry.effort,
          }))).toEqual([
            { wireModel: 'gemini-fixture-capable', endpoint: '/v1beta/models/:generateContent', effort: 'xhigh' },
          ]);

          // Requiring an unsupported thinking level excludes every model.
          const minimalSelected = isoSelect({
            catalogue: snapshot,
            endpoints: ['/v1beta/models/:generateContent'],
            supportedEfforts: ['minimal'],
            allowNoEffort: false,
            effortOverride: 'minimal',
            allowSelectorEndpoints: true,
            requiresTools: true,
            codingTiers,
            pricingCatalogue: null,
            runtimeCatalog: { gemini: [] },
          });
          expect(minimalSelected).toEqual([]);
        });
      } finally {
        if (previousPath === undefined) delete process.env.AWF_MODEL_API_MAPPING_PATH;
        else process.env.AWF_MODEL_API_MAPPING_PATH = previousPath;
        fs.rmSync(temp, { recursive: true, force: true });
      }
    });

    it('narrows Gemini eligibility using live supportedGenerationMethods without replacing exact reviewed facts', async () => {
      const gemini = createGeminiAdapter({ GEMINI_API_KEY: 'gem-test' });
      const runtimeRecords = parseProviderModelMetadata('gemini', {
        models: [
          { name: 'models/gemini-4-neon', supportedGenerationMethods: ['countTokens'] },
          { name: 'models/gemini-4-carbon', supportedGenerationMethods: ['generateContent', 'countTokens'] },
          { name: 'models/gemini-3.1-flash-image', supportedGenerationMethods: ['generateContent'] },
        ],
      });
      const handlers = makeManagementHandlers({
        adapters: [gemini],
        cachedModels: { gemini: runtimeRecords.map(record => record.id) },
        routingModelMetadata: { gemini: runtimeRecords },
        discoveryStates: { gemini: 'ready' },
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: ['low', 'medium', 'high'],
          },
        });
        expect(resp.statusCode).toBe(200);
        // gemini-4-neon (standard) is narrowed out because live supportedGenerationMethods omits generateContent;
        // gemini-3.1-flash-image stays excluded despite live generateContent because it lacks reviewed tool facts.
        expect(resp.json).toMatchObject({
          status: 'selected',
          provider: 'gemini',
          wire_model: 'gemini-4-carbon',
          endpoint: '/v1beta/models/:generateContent',
          effort: 'medium',
          tier: 'premium',
        });

        // /reflect also applies the live supportedGenerationMethods veto while retaining maintained_protocols.
        const reflect = await sendHttpRequest(srv.port, { method: 'GET', path: '/reflect' });
        const geminiRoutingModels = reflect.json.endpoints.find(ep => ep.provider === 'gemini').routing_models;
        expect(geminiRoutingModels.find(m => m.model_id === 'gemini-4-neon')).toMatchObject({
          supported_endpoints: [],
          candidate_metadata_complete: false,
          maintained_protocols: [expect.objectContaining({ protocol: 'generate_content' })],
        });
        expect(geminiRoutingModels.find(m => m.model_id === 'gemini-4-carbon')).toMatchObject({
          supported_endpoints: ['generate_content'],
          candidate_metadata_complete: true,
        });
      } finally {
        await srv.close();
      }
    });

    it('selects reviewed native Gemini models over HTTP POST /select-model, enforces thinking and endpoint constraints, and preserves guards', async () => {
      const gemini = createGeminiAdapter({ GEMINI_API_KEY: 'gem-test' });
      const discovered = [
        'gemini-4-neon',
        'gemini-4-carbon',
        'gemini-4-argon',
        'gemini-4-hydrogen',
        'gemini-3.8-flash',
        'gemini-3.1-flash-image',
        'gemini-2.5-pro',
        'gemini-4-neon-unreviewed',
      ];
      const handlers = makeManagementHandlers({
        adapters: [gemini],
        cachedModels: { gemini: discovered },
        routingModelMetadata: { gemini: discovered.map(id => ({ id })) },
        discoveryStates: { gemini: 'ready' },
      });
      const srv = await createTestServer(handlers);
      try {
        // Advertised in /reflect
        const reflect = await sendHttpRequest(srv.port, { method: 'GET', path: '/reflect' });
        expect(reflect.statusCode).toBe(200);
        expect(reflect.json.model_selector.supported_providers).toEqual(['gemini']);

        // Default objective selects standard tier gemini-4-neon on /v1beta/models/:generateContent
        const standard = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: ['low', 'medium', 'high'],
          },
        });
        expect(standard.statusCode).toBe(200);
        expect(standard.json).toEqual({
          status: 'selected',
          provider: 'gemini',
          wire_model: 'gemini-4-neon',
          endpoint: '/v1beta/models/:generateContent',
          effort: 'medium',
          tier: 'standard',
          selection_source: 'tier_fallback',
        });

        // Robust objective selects newest premium model gemini-4-carbon
        const robust = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'robust',
          },
        });
        expect(robust.json).toMatchObject({
          status: 'selected',
          provider: 'gemini',
          wire_model: 'gemini-4-carbon',
          endpoint: '/v1beta/models/:generateContent',
          effort: 'medium',
          tier: 'premium',
        });

        // xhigh override excludes gemini-4-carbon (caps at high) and selects gemini-4-neon
        const xhigh = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: ['low', 'medium', 'high', 'xhigh'],
            effort_override: 'xhigh',
            objective: 'robust',
          },
        });
        expect(xhigh.json).toMatchObject({
          status: 'selected',
          provider: 'gemini',
          wire_model: 'gemini-4-neon',
          endpoint: '/v1beta/models/:generateContent',
          effort: 'xhigh',
        });

        // Unsupported thinking settings (minimal/none/max) yield no_eligible_candidate
        for (const unsupportedEffort of ['minimal', 'none', 'max']) {
          const rejected = await sendHttpRequest(srv.port, {
            body: {
              provider: 'gemini',
              endpoints: ['/v1beta/models/:generateContent'],
              supported_efforts: [unsupportedEffort],
              allow_no_effort: false,
              effort_override: unsupportedEffort,
            },
          });
          expect(rejected.json).toEqual({ status: 'no_eligible_candidate', provider: 'gemini' });
        }

        // Omitted thinking is admitted when allow_no_effort is true (verified optional mode), rejected when false
        const omittedAllowed = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: [],
            allow_no_effort: true,
          },
        });
        expect(omittedAllowed.json).toMatchObject({
          status: 'selected',
          provider: 'gemini',
          wire_model: 'gemini-4-neon',
          endpoint: '/v1beta/models/:generateContent',
          effort: null,
        });
        const omittedDisallowed = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: [],
            allow_no_effort: false,
          },
        });
        expect(omittedDisallowed.json).toEqual({ status: 'no_eligible_candidate', provider: 'gemini' });

        // Incompatible OpenAI/Anthropic endpoints reject native Gemini candidates
        const wrongEndpoint = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/responses', '/chat/completions', '/v1/messages'],
            supported_efforts: ['low', 'medium', 'high'],
          },
        });
        expect(wrongEndpoint.json).toEqual({ status: 'no_eligible_candidate', provider: 'gemini' });

        // Candidate narrowing to unreviewed/non-tool models yields no_eligible_candidate
        const unreviewedOnly = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            candidate_models: ['gemini-3.1-flash-image', 'gemini-2.5-pro', 'gemini-4-neon-unreviewed'],
            supported_efforts: ['low', 'medium', 'high'],
          },
        });
        expect(unreviewedOnly.json).toEqual({ status: 'no_eligible_candidate', provider: 'gemini' });

        // Pricing and budget guards: AWF_MAX_AI_CREDITS fails closed without verified Gemini pricing,
        // and admits only models with verified pricing when supplied.
        process.env.AWF_MAX_AI_CREDITS = '10';
        const unpricedBudget = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: ['medium'],
          },
        });
        expect(unpricedBudget.json).toEqual({ status: 'no_eligible_candidate', provider: 'gemini' });

        process.env.AWF_API_PROXY_PROVIDERS = JSON.stringify({
          gemini: {
            models: {
              'gemini-4-hydrogen': {
                cost: { input: 0.0000015, output: 0.0000075, cache_read: 0.000000075, cache_write: 0 },
              },
            },
          },
        });
        resetProviderPricingOverlaysForTests();
        const pricedBudget = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: ['medium'],
          },
        });
        expect(pricedBudget.json).toMatchObject({
          status: 'selected',
          provider: 'gemini',
          wire_model: 'gemini-4-hydrogen',
          endpoint: '/v1beta/models/:generateContent',
          effort: 'medium',
          tier: 'lightweight',
        });
      } finally {
        await srv.close();
      }
    });

    it('enforces model policy, multiplier cap, discovery readiness, and keeps router classification closed for Gemini', async () => {
      const gemini = createGeminiAdapter({ GEMINI_API_KEY: 'gem-test' });
      process.env.AWF_MAX_MODEL_MULTIPLIER = '1.5';
      process.env.AWF_MODEL_MULTIPLIERS = JSON.stringify({
        'gemini-4-neon': 3,
        'gemini-4-hydrogen': 1,
      });

      const waitSpy = jest.fn(async () => 'ready');
      const handlers = makeManagementHandlers({
        adapters: [gemini],
        cachedModels: { gemini: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen'] },
        discoveryStates: { gemini: 'pending' },
        waitForProviderDiscovery: waitSpy,
        modelPolicy: { disallowedModels: ['gemini-4-carbon'] },
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: ['medium'],
          },
        });
        expect(waitSpy).toHaveBeenCalledWith('gemini', 50);
        expect(resp.json).toMatchObject({
          status: 'selected',
          provider: 'gemini',
          wire_model: 'gemini-4-hydrogen',
          endpoint: '/v1beta/models/:generateContent',
        });
      } finally {
        await srv.close();
      }

      // Router classification stays closed for Gemini and for the selector-only generateContent endpoint.
      expect(() => parseRoutingConfig(JSON.stringify({
        provider: 'gemini',
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/tmp/conv.json' },
      }))).toThrow(/routing\.provider is not supported/);
      expect(() => parseRoutingConfig(JSON.stringify({
        provider: 'copilot',
        endpoints: ['/v1beta/models/:generateContent'],
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/tmp/conv.json' },
      }))).toThrow(/routing\.endpoints\[0\] must be one of/);

      const routingCatalogue = createRoutingCatalogue({
        getAdapter: name => (name === 'gemini' ? gemini : null),
        getDiscoveredModels: () => ['gemini-4-neon'],
        getRuntimeModels: () => [],
      });
      await expect(routingCatalogue.getSnapshot({ provider: 'gemini' })).resolves.toEqual({
        provider: 'gemini',
        configured: false,
        discovery: 'failed',
      });
    });
  });
});
