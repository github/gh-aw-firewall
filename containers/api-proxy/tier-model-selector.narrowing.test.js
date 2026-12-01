'use strict';

const { buildNormalizedCatalogueSnapshot } = require('./routing-catalogue');
const { createRoutingProviderExecutor } = require('./routing-provider-executor');
const { createCopilotAdapter } = require('./providers/copilot');
const {
  getAiCreditsReflectState,
  applyAiCreditsUsage,
  checkModelPricing,
  resolveModelPricing,
} = require('./guards/ai-credits-guard');
const { applyMaxRunsInvocation } = require('./guards/max-runs-guard');
const { selectTierFallbackCandidates } = require('./tier-model-selector');
const {
  createTestServer,
  sendHttpRequest,
  makeManagementHandlers,
  runRoutingControllerFallback,
  setupTierModelSelectorTests,
} = require('./tier-model-selector.test-helpers');

describe('shared tier-fallback core and POST /select-model', () => {
  setupTierModelSelectorTests();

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
});
