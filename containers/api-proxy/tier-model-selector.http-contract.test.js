'use strict';

const fs = require('fs');
const http = require('http');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { once } = require('events');
const { createInterface } = require('readline');

const { createCopilotAdapter } = require('./providers/copilot');
const { createOpenAIAdapter } = require('./providers/openai');
const { createAnthropicAdapter } = require('./providers/anthropic');
const { GOOGLE_PROVIDER_ADAPTER_FACTORIES } = require('./providers/google-adapter');
const { createFoundryAdapter } = require('./providers/foundry');
const { createRoutingRouterClient } = require('./routing-router-client');
const createGeminiAdapter = GOOGLE_PROVIDER_ADAPTER_FACTORIES.gemini;
const createVertexAdapter = GOOGLE_PROVIDER_ADAPTER_FACTORIES.vertex;
const {
  MAX_CANDIDATE_MODEL_PATTERNS,
  MAX_CANDIDATE_MODEL_PATTERN_LENGTH,
  SELECT_MODEL_ROUTER_MAX_CONCURRENCY,
  validateSelectModelRequest,
} = require('./tier-model-selector');

const routerTest = process.env.AWF_TEST_ROUTER ? it : it.skip;

async function startFixtureRouter(binary, tables) {
  const listener = http.createServer();
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => (error ? reject(error) : resolve())));

  const child = spawn(binary, ['--routing-tables', tables, 'serve', '--bind', `127.0.0.1:${port}`, '--log-level', 'info'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, OTEL_SDK_DISABLED: 'true' },
  });
  const lines = createInterface({ input: child.stderr });
  let diagnostics = '';
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      lines.once('close', () => reject(new Error(`Fixture router did not start:\n${diagnostics}`)));
      lines.on('line', line => {
        diagnostics += `${line}\n`;
        if (line.includes('"msg":"listening"')) resolve();
      });
    });
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = once(child, 'close');
      child.kill();
      await closed;
    },
  };
}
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
          router_backed: false,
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
          { provider: 'copilot', supported_efforts: [], role: 123 },
          { provider: 'copilot', supported_efforts: [], role: '' },
          { provider: 'copilot', supported_efforts: [], role: 'bad role' },
          { provider: 'copilot', supported_efforts: [], role: 'main' },
          { provider: 'copilot', supported_efforts: [], role: 'MAIN' },
          { provider: 'copilot', supported_efforts: [], role: 'a'.repeat(129) },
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

  describe('router-backed POST /select-model, /reflect router_backed, and economy fallback', () => {
    const copilotModels = ['gpt-6.2-sol', 'claude-haiku-5.5', 'claude-opus-5.5'];
    const copilotMetadata = [
      { id: 'gpt-6.2-sol', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'claude-haiku-5.5', supportedEndpoints: ['/chat/completions', '/v1/messages'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
      { id: 'claude-opus-5.5', supportedEndpoints: ['/chat/completions', '/v1/messages'], supportedReasoningEfforts: ['low', 'medium', 'high'] },
    ];

    it('advertises router_backed: true stably on /reflect (even during router outage) and routes explicit objectives read-only while keeping default tier-only', async () => {
      const copilot = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const classifySpy = jest.fn(() => { throw new Error('must never classify on /select-model'); });
      let failRouter = false;
      const routeSpy = jest.fn(async (req) => {
        if (failRouter) {
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', transient: true });
        }
        const haikuHigh = req.models.find(c => c.model === 'github-copilot/claude-haiku-5.5' && c.effort === 'high');
        const solMed = req.models.find(c => c.model === 'github-copilot/gpt-6.2-sol' && c.effort === 'medium');
        const target = req.objective.mode === 'economy' ? haikuHigh : solMed;
        return { ranked_choices: [{ id: target.id, model: target.model, effort: target.effort }] };
      });
      const handlers = makeManagementHandlers({
        adapters: [copilot],
        cachedModels: { copilot: copilotModels },
        routingModelMetadata: { copilot: copilotMetadata },
        discoveryStates: { copilot: 'ready' },
        routerClient: { route: routeSpy, classify: classifySpy },
      });
      const srv = await createTestServer(handlers);
      try {
        const reflectBefore = await sendHttpRequest(srv.port, { method: 'GET', path: '/reflect' });
        expect(reflectBefore.json.model_selector).toEqual({
          endpoint: '/select-model',
          method: 'POST',
          supported_providers: ['copilot'],
          router_backed: true,
        });

        // Omitted and explicit "default" objectives stay strictly tier-only without calling the router.
        for (const body of [
          { provider: 'copilot', supported_efforts: ['low', 'medium', 'high'] },
          { provider: 'copilot', supported_efforts: ['low', 'medium', 'high'], objective: 'default' },
        ]) {
          const resp = await sendHttpRequest(srv.port, { body });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toMatchObject({
            status: 'selected',
            wire_model: 'gpt-6.2-sol',
            selection_source: 'tier_fallback',
          });
        }
        expect(routeSpy).not.toHaveBeenCalled();

        // Explicit routing objectives call POST /route with a fixed neutral conversation and zero classify calls.
        for (const objective of ['auto', 'economy', 'balanced', 'robust']) {
          const resp = await sendHttpRequest(srv.port, {
            body: { provider: 'copilot', supported_efforts: ['low', 'medium', 'high'], objective },
          });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toMatchObject({
            status: 'selected',
            provider: 'copilot',
            wire_model: objective === 'economy' ? 'claude-haiku-5.5' : 'gpt-6.2-sol',
            effort: objective === 'economy' ? 'high' : 'medium',
            tier: objective === 'economy' ? 'lightweight' : 'standard',
            selection_source: 'router',
          });
        }
        expect(classifySpy).not.toHaveBeenCalled();
        expect(routeSpy).toHaveBeenCalledTimes(4);
        const firstRoutePayload = routeSpy.mock.calls[0][0];
        expect(firstRoutePayload.objective).toEqual({ goal: 'cost', mode: 'auto' });
        expect(firstRoutePayload.classification).toBeUndefined();
        expect(firstRoutePayload.conversation).toEqual([
          { role: 'user', parts: [{ text: expect.any(String) }] },
        ]);

        // During a transient router outage, /reflect keeps router_backed: true and economy falls back lightweight-first.
        failRouter = true;
        const reflectOutage = await sendHttpRequest(srv.port, { method: 'GET', path: '/reflect' });
        expect(reflectOutage.json.model_selector.router_backed).toBe(true);

        const econFallback = await sendHttpRequest(srv.port, {
          body: { provider: 'copilot', supported_efforts: ['low', 'medium', 'high'], objective: 'economy' },
        });
        expect(econFallback.statusCode).toBe(200);
        expect(econFallback.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-haiku-5.5',
          effort: 'medium',
          tier: 'lightweight',
          selection_source: 'tier_fallback',
        });
      } finally {
        await srv.close();
      }
    });

    it('uses tier fallback without calling the router when no explicit effort is available', async () => {
      const copilot = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const route = jest.fn();
      const model = 'claude-haiku-4.5';
      const handlers = makeManagementHandlers({
        adapters: [copilot],
        cachedModels: { copilot: [model] },
        routingModelMetadata: {
          copilot: [{ id: model, supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: [] }],
        },
        routerClient: { route },
      });
      const srv = await createTestServer(handlers);
      try {
        for (const supportedEfforts of [null, []]) {
          const res = await sendHttpRequest(srv.port, {
            body: {
              provider: 'copilot',
              endpoints: ['/chat/completions'],
              supported_efforts: supportedEfforts,
              objective: 'economy',
            },
          });
          expect(res.statusCode).toBe(200);
          expect(res.json).toMatchObject({
            status: 'selected',
            wire_model: model,
            effort: null,
            selection_source: 'tier_fallback',
          });
        }
        expect(route).not.toHaveBeenCalled();
      } finally {
        await srv.close();
      }
    });

    it('applies static admission and budget preflight to router choices and falls back on no_route, malformed responses, timeout, or total veto', async () => {
      const copilot = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      process.env.AWF_MAX_MODEL_MULTIPLIER = '1';
      process.env.AWF_MODEL_MULTIPLIERS = JSON.stringify({
        'claude-opus-5.5': 3,
        'gpt-6.2-sol': 1,
        'claude-haiku-5.5': 0.33,
      });

      let mode = 'veto_first';
      const routeSpy = jest.fn(async (req, { signal }) => {
        const opus = req.models.find(c => c.model === 'github-copilot/claude-opus-5.5' && c.effort === 'medium');
        const haiku = req.models.find(c => c.model === 'github-copilot/claude-haiku-5.5' && c.effort === 'high');
        if (mode === 'veto_first') {
          return {
            ranked_choices: [
              { id: opus.id, model: opus.model, effort: opus.effort },
              { id: haiku.id, model: haiku.model, effort: haiku.effort },
            ],
          };
        }
        if (mode === 'veto_all') {
          return { ranked_choices: [{ id: opus.id, model: opus.model, effort: opus.effort }] };
        }
        if (mode === 'no_route') {
          throw Object.assign(new Error('no route'), { statusCode: 422, body: { code: 'no_route' } });
        }
        if (mode === 'malformed') {
          return { ranked_choices: [{ id: 'forged', model: 'github-copilot/forged' }] };
        }
        if (mode === 'timeout') {
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        return { ranked_choices: [] };
      });

      const handlers = makeManagementHandlers({
        adapters: [copilot],
        cachedModels: { copilot: copilotModels },
        routingModelMetadata: { copilot: copilotMetadata },
        discoveryStates: { copilot: 'ready' },
        routerClient: { route: routeSpy },
        selectModelRouterTimeoutMs: 40,
      });
      const srv = await createTestServer(handlers);
      try {
        // First router choice (opus, multiplier 3 > 1) fails preflight; second router choice (haiku) wins with selection_source: "router".
        const secondWins = await sendHttpRequest(srv.port, {
          body: { provider: 'copilot', supported_efforts: ['low', 'medium', 'high'], objective: 'balanced' },
        });
        expect(secondWins.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-haiku-5.5',
          effort: 'high',
          selection_source: 'router',
        });

        // All router-ranked choices vetoed, no_route, malformed response, and timeout all fall back cleanly to tier_fallback.
        for (const fallbackMode of ['veto_all', 'no_route', 'malformed', 'timeout']) {
          mode = fallbackMode;
          const resp = await sendHttpRequest(srv.port, {
            body: { provider: 'copilot', supported_efforts: ['low', 'medium', 'high'], objective: 'balanced' },
          });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toMatchObject({
            status: 'selected',
            wire_model: 'gpt-6.2-sol',
            effort: 'medium',
            tier: 'standard',
            selection_source: 'tier_fallback',
          });
        }
      } finally {
        await srv.close();
      }
    });

    it('normalizes recognized provider aliases and omits non-wire-representable namespaced IDs without disabling router ranking for the pool', async () => {
      const copilot = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const seenPayloads = [];
      const routeSpy = jest.fn(async (req) => {
        seenPayloads.push(req);
        const haiku = req.models.find(c => c.model === 'github-copilot/claude-haiku-5.5' && c.effort === 'high');
        return { ranked_choices: [{ id: haiku.id, model: haiku.model, effort: haiku.effort }] };
      });
      const handlers = makeManagementHandlers({
        adapters: [copilot],
        cachedModels: {
          copilot: ['org/namespaced-model', 'copilot/claude-sonnet-5.5', 'claude-haiku-5.5'],
        },
        routingModelMetadata: {
          copilot: [
            { id: 'org/namespaced-model', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: ['medium'] },
            { id: 'copilot/claude-sonnet-5.5', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: ['medium'] },
            { id: 'claude-haiku-5.5', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: ['high'] },
          ],
        },
        discoveryStates: { copilot: 'ready' },
        routerClient: { route: routeSpy },
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: { provider: 'copilot', supported_efforts: ['medium', 'high'], objective: 'economy' },
        });
        expect(resp.statusCode).toBe(200);
        expect(resp.json).toMatchObject({
          status: 'selected',
          provider: 'copilot',
          wire_model: 'claude-haiku-5.5',
          effort: 'high',
          selection_source: 'router',
        });
        expect(seenPayloads).toHaveLength(1);
        const offeredModels = seenPayloads[0].models.map(m => m.model);
        expect(offeredModels).toEqual(expect.arrayContaining([
          'github-copilot/claude-sonnet-5.5',
          'github-copilot/claude-haiku-5.5',
        ]));
        expect(offeredModels.every(m => /^[^/]+\/[^/]+$/.test(m))).toBe(true);

        // When only an unrepresentable namespaced model matches, skip POST /route and fall back cleanly.
        const onlyNamespaced = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['medium'],
            candidate_models: ['*namespaced-model'],
            objective: 'economy',
          },
        });
        expect(onlyNamespaced.statusCode).toBe(200);
        expect(onlyNamespaced.json).toMatchObject({
          status: 'selected',
          provider: 'copilot',
          wire_model: 'org/namespaced-model',
          effort: 'medium',
          selection_source: 'tier_fallback',
        });
        expect(routeSpy).toHaveBeenCalledTimes(1);
      } finally {
        await srv.close();
      }
    });

    it('translates native Gemini gemini/... identities to google/... over the real router client against the shipped cost-economy table', async () => {
      const gemini = createGeminiAdapter({ GEMINI_API_KEY: 'gem-test' });
      const discovered = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.8-flash'];
      const economyTable = JSON.parse(fs.readFileSync(
        path.resolve(__dirname, '../router/routing/cost-economy.json'),
        'utf8',
      ));
      const neutralOrder = economyTable.rankings.find(entry => entry.applies_to.includes('unknown/unknown/unknown')).choices;
      const orderRank = new Map(neutralOrder.map((pair, idx) => [pair, idx]));

      const seenPayloads = [];
      const routerServer = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          seenPayloads.push(payload);
          const eligible = payload.models
            .filter(c => orderRank.has(`${c.model}${c.effort ? `:${c.effort}` : ''}`))
            .sort((a, b) =>
              orderRank.get(`${a.model}${a.effort ? `:${a.effort}` : ''}`) -
              orderRank.get(`${b.model}${b.effort ? `:${b.effort}` : ''}`),
            );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ranked_choices: eligible.map(({ id, model, effort }) => ({
              id,
              model,
              ...(effort === undefined ? {} : { effort }),
            })),
          }));
        });
      });
      await new Promise(resolve => routerServer.listen(0, '127.0.0.1', resolve));
      const routerClient = createRoutingRouterClient({ baseUrl: `http://127.0.0.1:${routerServer.address().port}` });

      const handlers = makeManagementHandlers({
        adapters: [gemini],
        cachedModels: { gemini: discovered },
        routingModelMetadata: { gemini: discovered.map(id => ({ id })) },
        discoveryStates: { gemini: 'ready' },
        routerClient,
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'economy',
          },
        });
        expect(resp.statusCode).toBe(200);
        expect(resp.json).toMatchObject({
          status: 'selected',
          provider: 'gemini',
          endpoint: '/v1beta/models/:generateContent',
          selection_source: 'router',
        });
        expect(discovered).toContain(resp.json.wire_model);
        expect(seenPayloads).toHaveLength(1);
        expect(seenPayloads[0].models.every(m => m.model.startsWith('google/'))).toBe(true);
      } finally {
        await srv.close();
        await new Promise(resolve => routerServer.close(resolve));
      }
    });

    routerTest('routes native Gemini via POST /select-model against the shipped Go router binary and routing tables', async () => {
      const gemini = createGeminiAdapter({ GEMINI_API_KEY: 'gem-test' });
      const discovered = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-3.8-flash'];
      const router = await startFixtureRouter(
        process.env.AWF_TEST_ROUTER,
        path.resolve(__dirname, '../router/routing'),
      );
      const handlers = makeManagementHandlers({
        adapters: [gemini],
        cachedModels: { gemini: discovered },
        routingModelMetadata: { gemini: discovered.map(id => ({ id })) },
        discoveryStates: { gemini: 'ready' },
        routerClient: createRoutingRouterClient({ baseUrl: router.baseUrl }),
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'gemini',
            endpoints: ['/v1beta/models/:generateContent'],
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'economy',
          },
        });
        expect(resp.statusCode).toBe(200);
        expect(resp.json).toMatchObject({
          status: 'selected',
          provider: 'gemini',
          endpoint: '/v1beta/models/:generateContent',
          selection_source: 'router',
        });
        expect(discovered).toContain(resp.json.wire_model);
      } finally {
        await srv.close();
        await router.stop();
      }
    });

    it('falls back immediately when management router concurrency is saturated and cancels in-flight calls on client disconnect', async () => {
      const copilot = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const releases = [];
      let startedCount = 0;
      let allSaturated;
      const saturated = new Promise(resolve => { allSaturated = resolve; });
      const routeSpy = jest.fn((req, { signal }) => {
        if (startedCount < SELECT_MODEL_ROUTER_MAX_CONCURRENCY) {
          startedCount += 1;
          if (startedCount === SELECT_MODEL_ROUTER_MAX_CONCURRENCY) allSaturated();
          return new Promise((resolve, reject) => {
            releases.push(() => {
              const haiku = req.models.find(c => c.model === 'github-copilot/claude-haiku-5.5' && c.effort === 'high');
              resolve({ ranked_choices: [{ id: haiku.id, model: haiku.model, effort: haiku.effort }] });
            });
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          });
        }
        const haiku = req.models.find(c => c.model === 'github-copilot/claude-haiku-5.5' && c.effort === 'high');
        return Promise.resolve({ ranked_choices: [{ id: haiku.id, model: haiku.model, effort: haiku.effort }] });
      });

      const handlers = makeManagementHandlers({
        adapters: [copilot],
        cachedModels: { copilot: copilotModels },
        routingModelMetadata: { copilot: copilotMetadata },
        discoveryStates: { copilot: 'ready' },
        routerClient: { route: routeSpy },
        selectModelRouterTimeoutMs: 5_000,
      });
      const srv = await createTestServer(handlers);
      try {
        // Hold all management router concurrency slots.
        const inFlightPromises = Array.from({ length: SELECT_MODEL_ROUTER_MAX_CONCURRENCY }, () =>
          sendHttpRequest(srv.port, {
            body: { provider: 'copilot', supported_efforts: ['low', 'medium', 'high'], objective: 'economy' },
          }),
        );
        await saturated;

        // An additional concurrent request falls back immediately without invoking the router.
        const busyResp = await sendHttpRequest(srv.port, {
          body: { provider: 'copilot', supported_efforts: ['low', 'medium', 'high'], objective: 'economy' },
        });
        expect(busyResp.statusCode).toBe(200);
        expect(busyResp.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-haiku-5.5',
          effort: 'medium',
          tier: 'lightweight',
          selection_source: 'tier_fallback',
        });
        expect(routeSpy).toHaveBeenCalledTimes(SELECT_MODEL_ROUTER_MAX_CONCURRENCY);

        // Release all held requests and verify each succeeded via router.
        for (const release of releases) release();
        const heldResponses = await Promise.all(inFlightPromises);
        for (const resp of heldResponses) {
          expect(resp.json).toMatchObject({
            status: 'selected',
            wire_model: 'claude-haiku-5.5',
            effort: 'high',
            selection_source: 'router',
          });
        }

        // Now verify client disconnect aborts an in-flight router call and releases its slot.
        let abortObserved;
        const aborted = new Promise(resolve => { abortObserved = resolve; });
        let disconnectStarted;
        const disconnectInFlight = new Promise(resolve => { disconnectStarted = resolve; });
        routeSpy.mockImplementationOnce((_req, { signal }) => {
          disconnectStarted();
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              abortObserved(true);
              reject(new Error('aborted'));
            }, { once: true });
          });
        });

        const disconnectedReq = http.request({
          hostname: '127.0.0.1',
          port: srv.port,
          path: '/select-model',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        disconnectedReq.on('error', () => {});
        disconnectedReq.end(JSON.stringify({
          provider: 'copilot',
          supported_efforts: ['low', 'medium', 'high'],
          objective: 'economy',
        }));
        await disconnectInFlight;
        disconnectedReq.destroy();

        const didAbort = await Promise.race([
          aborted,
          new Promise(resolve => setTimeout(() => resolve(false), 500)),
        ]);
        expect(didAbort).toBe(true);

        // Slot was released, so the next request succeeds through the router again.
        const afterDisconnect = await sendHttpRequest(srv.port, {
          body: { provider: 'copilot', supported_efforts: ['low', 'medium', 'high'], objective: 'economy' },
        });
        expect(afterDisconnect.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-haiku-5.5',
          effort: 'high',
          selection_source: 'router',
        });
      } finally {
        await srv.close();
      }
    });

    it('uses provider-bound cached sub-agent classifications for routing and tier fallback, degrades unstaged or mismatched roles, and audits only matching host-staged selections', async () => {
      const copilot = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const classifySpy = jest.fn(() => { throw new Error('must never classify on /select-model'); });
      const stagedConversation = [{ role: 'user', parts: [{ text: 'Classify CI failure logs.' }] }];
      const degradedConversation = [{ role: 'user', parts: [{ text: 'Summarize changed files.' }] }];
      const economyClassification = {
        labels: { task_type: 'analyze', scope: 'local', task_complexity: 'trivial' },
        mode: 'economy',
      };
      const stagedRoles = new Map([
        ['failure-classifier', {
          provider: 'copilot',
          conversation: stagedConversation,
          classification: economyClassification,
        }],
        ['degraded-helper', {
          provider: 'copilot',
          conversation: degradedConversation,
          classification: null,
        }],
        ['openai-helper', {
          provider: 'openai',
          conversation: stagedConversation,
          classification: economyClassification,
        }],
      ]);

      let failRouter = false;
      const seenRouteCalls = [];
      const routeSpy = jest.fn(async (req, opts) => {
        seenRouteCalls.push({ req, trace: opts?.trace });
        if (failRouter) {
          throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED', transient: true });
        }
        const effectiveMode = req.objective.mode === 'auto'
          ? (req.classification?.mode && req.classification.mode !== 'unknown' ? req.classification.mode : 'balanced')
          : req.objective.mode;
        const wanted = effectiveMode === 'economy'
          ? { model: 'github-copilot/claude-haiku-5.5', effort: 'high' }
          : effectiveMode === 'robust'
            ? { model: 'github-copilot/claude-opus-5.5', effort: 'high' }
            : { model: 'github-copilot/gpt-6.2-sol', effort: 'medium' };
        const match = req.models.find(c => c.model === wanted.model && c.effort === wanted.effort);
        return { ranked_choices: [{ id: match.id, model: match.model, effort: match.effort }] };
      });
      const auditRecords = [];
      let throwOnAudit = false;
      const recordSubagentSelection = jest.fn(record => {
        if (throwOnAudit) throw new Error('audit sink failed');
        auditRecords.push(record);
      });

      const handlers = makeManagementHandlers({
        adapters: [copilot],
        cachedModels: { copilot: [...copilotModels, 'claude-haiku-4.5'] },
        routingModelMetadata: {
          copilot: [
            ...copilotMetadata,
            { id: 'claude-haiku-4.5', supportedEndpoints: ['/chat/completions'], supportedReasoningEfforts: [] },
          ],
        },
        discoveryStates: { copilot: 'ready' },
        routerClient: { route: routeSpy, classify: classifySpy },
        getSubagentClassification: role => stagedRoles.get(role) ?? null,
        recordSubagentSelection,
      });
      const srv = await createTestServer(handlers);
      try {
        // 1. Matching staged role + auto: passes staged conversation and classification, resolves to economy, records audit.
        const autoRouter = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'auto',
            role: 'failure-classifier',
          },
        });
        expect(autoRouter.statusCode).toBe(200);
        expect(autoRouter.json).toMatchObject({
          status: 'selected',
          provider: 'copilot',
          wire_model: 'claude-haiku-5.5',
          effort: 'high',
          tier: 'lightweight',
          selection_source: 'router',
        });
        expect(seenRouteCalls[0].req.objective).toEqual({ goal: 'cost', mode: 'auto' });
        expect(seenRouteCalls[0].req.conversation).toEqual(stagedConversation);
        expect(seenRouteCalls[0].req.classification).toEqual(economyClassification);
        expect(seenRouteCalls[0].trace.attributes['gh_aw_router.classification.present']).toBe(true);
        expect(auditRecords).toEqual([{
          role: 'failure-classifier',
          provider: 'copilot',
          wire_model: 'claude-haiku-5.5',
          effort: 'high',
          selection_source: 'router',
        }]);

        // 2. Explicit objective override (robust) on economy-classified role uses robust mode with cached labels.
        const robustOverride = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'robust',
            role: 'failure-classifier',
          },
        });
        expect(robustOverride.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-opus-5.5',
          effort: 'high',
          selection_source: 'router',
        });
        expect(seenRouteCalls[1].req.objective).toEqual({ goal: 'cost', mode: 'robust' });
        expect(seenRouteCalls[1].req.classification).toEqual(economyClassification);

        // 3. Degraded startup classification (null) preserves staged conversation, omits classification, and records audit.
        const degradedRole = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'auto',
            role: 'degraded-helper',
          },
        });
        expect(degradedRole.json).toMatchObject({
          status: 'selected',
          wire_model: 'gpt-6.2-sol',
          effort: 'medium',
          selection_source: 'router',
        });
        expect(seenRouteCalls[2].req.conversation).toEqual(degradedConversation);
        expect(seenRouteCalls[2].req.classification).toBeUndefined();
        expect(seenRouteCalls[2].trace.attributes['gh_aw_router.classification.present']).toBe(false);

        // 4. Unstaged role and provider-mismatched role use neutral conversation, omit classification, and write no audit record.
        const auditCountBeforeUnmatched = auditRecords.length;
        for (const role of ['repo-agent', 'openai-helper']) {
          const resp = await sendHttpRequest(srv.port, {
            body: {
              provider: 'copilot',
              supported_efforts: ['low', 'medium', 'high'],
              objective: 'auto',
              role,
            },
          });
          expect(resp.statusCode).toBe(200);
          expect(resp.json).toMatchObject({
            status: 'selected',
            wire_model: 'gpt-6.2-sol',
            selection_source: 'router',
          });
          const lastCall = seenRouteCalls[seenRouteCalls.length - 1];
          expect(lastCall.req.conversation).toEqual([{ role: 'user', parts: [{ text: 'Neutral model selection.' }] }]);
          expect(lastCall.req.classification).toBeUndefined();
        }
        expect(auditRecords).toHaveLength(auditCountBeforeUnmatched);

        // 5. Router outage: auto falls back using cached economy level (lightweight-first) and records tier_fallback;
        //    explicit robust falls back premium-first; unstaged/degraded auto falls back standard-first.
        failRouter = true;
        const autoFallback = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'auto',
            role: 'failure-classifier',
          },
        });
        expect(autoFallback.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-haiku-5.5',
          effort: 'medium',
          tier: 'lightweight',
          selection_source: 'tier_fallback',
        });
        expect(auditRecords[auditRecords.length - 1]).toEqual({
          role: 'failure-classifier',
          provider: 'copilot',
          wire_model: 'claude-haiku-5.5',
          effort: 'medium',
          selection_source: 'tier_fallback',
        });

        const robustFallback = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'robust',
            role: 'failure-classifier',
          },
        });
        expect(robustFallback.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-opus-5.5',
          effort: 'medium',
          tier: 'premium',
          selection_source: 'tier_fallback',
        });

        const mismatchedFallback = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'auto',
            role: 'openai-helper',
          },
        });
        expect(mismatchedFallback.json).toMatchObject({
          status: 'selected',
          wire_model: 'gpt-6.2-sol',
          tier: 'standard',
          selection_source: 'tier_fallback',
        });

        // 6. Effortless selection for staged role records effort: null.
        const effortlessResp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/chat/completions'],
            candidate_models: ['claude-haiku-4.5'],
            supported_efforts: null,
            objective: 'auto',
            role: 'failure-classifier',
          },
        });
        expect(effortlessResp.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-haiku-4.5',
          effort: null,
          selection_source: 'tier_fallback',
        });
        expect(auditRecords[auditRecords.length - 1]).toEqual({
          role: 'failure-classifier',
          provider: 'copilot',
          wire_model: 'claude-haiku-4.5',
          effort: null,
          selection_source: 'tier_fallback',
        });

        // 7. no_eligible_candidate writes no audit record; throwing audit sink never breaks 200 response.
        const countBeforeEmpty = auditRecords.length;
        const noMatch = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            candidate_models: ['does-not-exist'],
            supported_efforts: ['medium'],
            objective: 'auto',
            role: 'failure-classifier',
          },
        });
        expect(noMatch.json).toEqual({ status: 'no_eligible_candidate', provider: 'copilot' });
        expect(auditRecords).toHaveLength(countBeforeEmpty);

        throwOnAudit = true;
        const resilientResp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'auto',
            role: 'failure-classifier',
          },
        });
        expect(resilientResp.statusCode).toBe(200);
        expect(resilientResp.json).toMatchObject({
          status: 'selected',
          wire_model: 'claude-haiku-5.5',
          selection_source: 'tier_fallback',
        });

        // 8. Client disconnect during router ranking writes no phantom subagent_selection record.
        throwOnAudit = false;
        failRouter = false;
        const countBeforeDisconnect = auditRecords.length;
        let disconnectStarted;
        const disconnectInFlight = new Promise(resolve => { disconnectStarted = resolve; });
        let disconnectAborted;
        const aborted = new Promise(resolve => { disconnectAborted = resolve; });
        routeSpy.mockImplementationOnce((_req, { signal }) => {
          disconnectStarted();
          return new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => {
              disconnectAborted(true);
              reject(new Error('aborted'));
            }, { once: true });
          });
        });
        const disconnectedReq = http.request({
          hostname: '127.0.0.1',
          port: srv.port,
          path: '/select-model',
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
        });
        disconnectedReq.on('error', () => {});
        disconnectedReq.end(JSON.stringify({
          provider: 'copilot',
          supported_efforts: ['low', 'medium', 'high'],
          objective: 'auto',
          role: 'failure-classifier',
        }));
        await disconnectInFlight;
        disconnectedReq.destroy();
        await Promise.race([aborted, new Promise(resolve => setTimeout(resolve, 500))]);
        await new Promise(resolve => setImmediate(resolve));
        expect(auditRecords).toHaveLength(countBeforeDisconnect);
        expect(classifySpy).not.toHaveBeenCalled();
      } finally {
        await srv.close();
      }
    });

    routerTest('routes a host-staged role via POST /select-model with cached classification against the shipped Go router binary', async () => {
      const copilot = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const router = await startFixtureRouter(
        process.env.AWF_TEST_ROUTER,
        path.resolve(__dirname, '../router/routing'),
      );
      const stagedConversation = [{ role: 'user', parts: [{ text: 'Classify CI failure logs.' }] }];
      const economyClassification = {
        labels: { task_type: 'analyze', scope: 'local', task_complexity: 'trivial' },
        mode: 'economy',
      };
      const auditRecords = [];
      const handlers = makeManagementHandlers({
        adapters: [copilot],
        cachedModels: { copilot: copilotModels },
        routingModelMetadata: { copilot: copilotMetadata },
        discoveryStates: { copilot: 'ready' },
        routerClient: createRoutingRouterClient({ baseUrl: router.baseUrl }),
        getSubagentClassification: role => (role === 'failure-classifier' ? {
          provider: 'copilot',
          conversation: stagedConversation,
          classification: economyClassification,
        } : null),
        recordSubagentSelection: record => auditRecords.push(record),
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            supported_efforts: ['low', 'medium', 'high'],
            objective: 'auto',
            role: 'failure-classifier',
          },
        });
        expect(resp.statusCode).toBe(200);
        expect(resp.json).toMatchObject({
          status: 'selected',
          provider: 'copilot',
          selection_source: 'router',
        });
        expect(copilotModels).toContain(resp.json.wire_model);
        expect(auditRecords).toEqual([{
          role: 'failure-classifier',
          provider: 'copilot',
          wire_model: resp.json.wire_model,
          effort: resp.json.effort,
          selection_source: 'router',
        }]);
      } finally {
        await srv.close();
        await router.stop();
      }
    });
  });
});
