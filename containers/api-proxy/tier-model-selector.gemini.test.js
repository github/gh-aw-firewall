'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { createRoutingCatalogue } = require('./routing-catalogue');
const { parseProviderModelMetadata } = require('./runtime-model-catalog');
const { GOOGLE_PROVIDER_ADAPTER_FACTORIES } = require('./providers/google-adapter');
const createGeminiAdapter = GOOGLE_PROVIDER_ADAPTER_FACTORIES.gemini;
const { parseRoutingConfig } = require('./routing-config');
const { resetProviderPricingOverlaysForTests } = require('./provider-pricing-overlays');
const {
  createTestServer,
  sendHttpRequest,
  makeManagementHandlers,
  setupTierModelSelectorTests,
} = require('./tier-model-selector.test-helpers');

describe('shared tier-fallback core and POST /select-model', () => {
  setupTierModelSelectorTests();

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
        expect(waitSpy).toHaveBeenCalledWith('gemini', 50, expect.any(AbortSignal));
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
