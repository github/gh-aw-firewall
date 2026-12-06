'use strict';

const http = require('http');
const net = require('net');

const { createCopilotAdapter } = require('./providers/copilot');
const { createOpenAIAdapter } = require('./providers/openai');
const { createAnthropicAdapter } = require('./providers/anthropic');
const { GOOGLE_PROVIDER_ADAPTER_FACTORIES } = require('./providers/google-adapter');
const { createFoundryAdapter } = require('./providers/foundry');
const createGeminiAdapter = GOOGLE_PROVIDER_ADAPTER_FACTORIES.gemini;
const createVertexAdapter = GOOGLE_PROVIDER_ADAPTER_FACTORIES.vertex;
const {
  MAX_CANDIDATE_MODEL_PATTERNS,
  MAX_CANDIDATE_MODEL_PATTERN_LENGTH,
  validateSelectModelRequest,
} = require('./tier-model-selector');
const {
  createTestServer,
  sendHttpRequest,
  makeManagementHandlers,
  setupTierModelSelectorTests,
} = require('./tier-model-selector.test-helpers');

describe('shared tier-fallback core and POST /select-model', () => {
  setupTierModelSelectorTests();

  describe('HTTP contract: /reflect discovery, schema bounds, unsupported_provider, and readiness states', () => {
    it('cancels a discovery wait when the client disconnects', async () => {
      const state = require('./provider-discovery-state');
      state.resetModelCacheState();
      const adapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
      let notifyWait;
      const started = new Promise(resolve => { notifyWait = resolve; });
      let waiting;
      const handlers = makeManagementHandlers({
        adapters: [adapter],
        discoveryStates: { openai: 'pending' },
        waitForProviderDiscovery: (provider, timeout, signal) => {
          waiting = state.waitForProviderDiscovery(provider, timeout, signal);
          notifyWait();
          return waiting;
        },
        selectModelDiscoveryWaitMs: 5_000,
      });
      const srv = await createTestServer(handlers);
      const req = http.request({ hostname: '127.0.0.1', port: srv.port, path: '/select-model', method: 'POST' });
      req.on('error', () => {});
      try {
        req.end(JSON.stringify({ provider: 'openai', supported_efforts: ['medium'] }));
        await started;
        req.destroy();
        const result = await Promise.race([
          waiting,
          new Promise(resolve => setTimeout(() => resolve('not_cancelled'), 500)),
        ]);
        expect(result).toBe('pending');
      } finally {
        req.destroy();
        state.resetModelCacheState();
        await srv.close();
      }
    });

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
          expect(waitForProviderDiscovery).toHaveBeenCalledWith('openai', 50, expect.any(AbortSignal));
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
        expect(waitSpy).toHaveBeenCalledWith('openai', 25, expect.any(AbortSignal));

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
});
