'use strict';

const { createCopilotAdapter } = require('./providers/copilot');
const { createOpenAIAdapter } = require('./providers/openai');
const { createAnthropicAdapter } = require('./providers/anthropic');
const {
  CONVERSATION,
  createTestServer,
  sendHttpRequest,
  makeManagementHandlers,
  runRoutingControllerFallback,
  setupTierModelSelectorTests,
} = require('./tier-model-selector.test-helpers');

describe('shared tier-fallback core and POST /select-model', () => {
  setupTierModelSelectorTests();

  async function assertFallbackSelectModelParity(tc) {
    const routed = await runRoutingControllerFallback({
      provider: tc.provider,
      adapter: tc.adapter,
      discoveredModels: tc.discoveredModels,
      runtimeModels: tc.runtimeModels,
      endpoints: tc.endpoints,
      supportedEfforts: tc.supportedEfforts,
      objective: { goal: 'cost', mode: tc.routingMode },
      ...(tc.codingTiers ? { codingTiers: tc.codingTiers } : {}),
    });
    expect(routed.ok).toBe(true);
    expect(routed.selection.selection_source).toBe('fallback');

    const handlers = makeManagementHandlers({
      adapters: [tc.adapter],
      cachedModels: { [tc.provider]: tc.discoveredModels },
      routingModelMetadata: { [tc.provider]: tc.runtimeModels },
      discoveryStates: { [tc.provider]: 'ready' },
      ...(tc.codingTiers ? { codingTiers: tc.codingTiers } : {}),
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
          name: 'copilot economy objective prefers lightweight over standard',
          provider: 'copilot',
          adapter: copilotAdapter,
          discoveredModels: ['gpt-6.2-sol', 'claude-haiku-5.5'],
          runtimeModels: [
            { id: 'gpt-6.2-sol', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
            { id: 'claude-haiku-5.5', supportedEndpoints: ['/chat/completions', '/v1/messages'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
          ],
          endpoints: ['/responses', '/chat/completions'],
          supportedEfforts: ['low', 'medium', 'high'],
          routingMode: 'economy',
          selectorObjective: 'economy',
          expected: {
            provider: 'copilot',
            wire_model: 'claude-haiku-5.5',
            endpoint: '/chat/completions',
            effort: 'medium',
            tier: 'lightweight',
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
        await assertFallbackSelectModelParity(tc);
      }
    });

    it('matches Copilot cross-vendor coding-tier priority across default and robust objectives', async () => {
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const endpoints = ['/responses', '/chat/completions'];
      const efforts = ['low', 'medium', 'high'];
      const chatRecord = id => ({
        id,
        supportedEndpoints: ['/chat/completions'],
        supportedReasoningEfforts: efforts,
      });
      const responsesRecord = id => ({
        id,
        supportedEndpoints: ['/responses'],
        supportedReasoningEfforts: efforts,
      });

      const cases = [
        {
          runtimeModels: [
            chatRecord('gemini-4-neon'),
            chatRecord('mai-code-2'),
            chatRecord('claude-sonnet-5.5'),
            responsesRecord('gpt-6.2-sol'),
          ],
          routingMode: 'balanced',
          selectorObjective: 'default',
          expected: { wire_model: 'gpt-6.2-sol', endpoint: '/responses', tier: 'standard' },
        },
        {
          runtimeModels: [chatRecord('mai-code-2'), chatRecord('gemini-4-neon')],
          routingMode: 'balanced',
          selectorObjective: 'default',
          expected: { wire_model: 'gemini-4-neon', endpoint: '/chat/completions', tier: 'standard' },
        },
        {
          // Bundled gemini-4-hydrogen (2026-11-12) is older than mai-code-2-flash (2026-11-17),
          // so Google only wins via vendor bucket priority.
          runtimeModels: [chatRecord('mai-code-2-flash'), chatRecord('gemini-4-hydrogen')],
          routingMode: 'balanced',
          selectorObjective: 'default',
          expected: { wire_model: 'gemini-4-hydrogen', endpoint: '/chat/completions', tier: 'lightweight' },
        },
        {
          runtimeModels: [
            chatRecord('gemini-4-argon'),
            chatRecord('claude-opus-5.5'),
            responsesRecord('gpt-6.2-sol'),
          ],
          routingMode: 'robust',
          selectorObjective: 'robust',
          expected: { wire_model: 'claude-opus-5.5', endpoint: '/chat/completions', tier: 'premium' },
        },
        {
          // Opaque Google-recorded ID beats both newer xai and newer unrecorded gpt-* IDs,
          // proving recorded vendor (not model-name inference) drives bucketing.
          runtimeModels: [
            chatRecord('gpt-unrecorded-premium'),
            chatRecord('grok-4.7'),
            chatRecord('opaque-google-premium'),
          ],
          routingMode: 'robust',
          selectorObjective: 'robust',
          codingTiers: {
            'opaque-google-premium': { tier: 'premium', releaseDate: '2026-10-01', vendor: 'google' },
            'grok-4-7': { tier: 'premium', releaseDate: '2026-11-20', vendor: 'xai' },
            'gpt-unrecorded-premium': { tier: 'premium', releaseDate: '2026-11-21' },
          },
          expected: { wire_model: 'opaque-google-premium', endpoint: '/chat/completions', tier: 'premium' },
        },
      ];

      for (const tc of cases) {
        await assertFallbackSelectModelParity({
          provider: 'copilot',
          adapter: copilotAdapter,
          discoveredModels: tc.runtimeModels.map(({ id }) => id),
          runtimeModels: tc.runtimeModels,
          endpoints,
          supportedEfforts: efforts,
          routingMode: tc.routingMode,
          selectorObjective: tc.selectorObjective,
          codingTiers: tc.codingTiers,
          expected: { provider: 'copilot', effort: 'medium', ...tc.expected },
        });
      }
    });

    it('applies Copilot vendor priority for effort-unaware Chat Completions selection', async () => {
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const models = [
        'gemini-4-neon',
        'mai-code-2',
        'claude-sonnet-5.5',
        'mai-code-2-flash',
        'gemini-4-hydrogen',
      ];
      const runtimeModels = models.map(id => ({
        id,
        supportedEndpoints: ['/chat/completions'],
        supportedReasoningEfforts: ['low', 'medium', 'high'],
      }));
      const handlers = makeManagementHandlers({
        adapters: [copilotAdapter],
        cachedModels: { copilot: models },
        routingModelMetadata: { copilot: runtimeModels },
        discoveryStates: { copilot: 'ready' },
      });
      const srv = await createTestServer(handlers);
      try {
        const rows = [
          [null, 'claude-sonnet-5.5', 'standard'],
          [['mai-code-2', 'gemini-4-neon'], 'gemini-4-neon', 'standard'],
          [['mai-code-2-flash', 'gemini-4-hydrogen'], 'gemini-4-hydrogen', 'lightweight'],
        ];
        for (const [candidateModels, wireModel, tier] of rows) {
          const resp = await sendHttpRequest(srv.port, {
            body: {
              provider: 'copilot',
              endpoints: ['/chat/completions'],
              candidate_models: candidateModels,
              supported_efforts: null,
              allow_no_effort: true,
              effort_override: null,
              objective: 'default',
            },
          });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toEqual({
            status: 'selected',
            provider: 'copilot',
            wire_model: wireModel,
            endpoint: '/chat/completions',
            effort: null,
            tier,
            selection_source: 'tier_fallback',
          });
        }
      } finally {
        await srv.close();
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
});
