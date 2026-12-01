'use strict';

const { createCopilotAdapter } = require('./providers/copilot');
const { createOpenAIAdapter } = require('./providers/openai');
const {
  createTestServer,
  sendHttpRequest,
  makeManagementHandlers,
  runRoutingControllerFallback,
  setupTierModelSelectorTests,
} = require('./tier-model-selector.test-helpers');

describe('shared tier-fallback core and POST /select-model', () => {
  setupTierModelSelectorTests();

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

    it.each([
      ['picks the newest standard model with unknown omission mode', {}, 'claude-sonnet-5.5', 'standard'],
      ['keeps [] restricted to verified effort omission', { supported_efforts: [] }, 'claude-haiku-4.5', 'lightweight'],
      ['admits a model with forbidden effort', { candidate_models: ['claude-haiku-4.5'] }, 'claude-haiku-4.5', 'lightweight'],
      ['rejects an incompatible endpoint', { candidate_models: ['gpt-6.2-sol'] }, null, null],
      ['rejects a model without tool calls', { candidate_models: ['claude-opus-5.5'] }, null, null],
      ['rejects allow_no_effort: false', { allow_no_effort: false }, null, null],
      ['rejects any explicit effort override', { effort_override: 'high' }, null, null],
    ])('model-only Copilot selection %s', async (_label, fields, wireModel, tier) => {
      const copilotAdapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'gho_test' });
      const models = [
        {
          id: 'claude-sonnet-5',
          supportedEndpoints: ['/chat/completions'],
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
        {
          id: 'claude-sonnet-5.5',
          supportedEndpoints: ['/chat/completions'],
          supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        },
        {
          id: 'claude-haiku-4.5',
          supportedEndpoints: ['/chat/completions'],
          supportedReasoningEfforts: [],
        },
        {
          id: 'gpt-6.2-sol',
          supportedEndpoints: ['/responses'],
          supportedReasoningEfforts: ['low', 'medium', 'high'],
        },
        {
          id: 'claude-opus-5.5',
          supportedEndpoints: ['/chat/completions'],
          supportedReasoningEfforts: ['low', 'medium', 'high'],
          capabilities: { supports: { tool_calls: false } },
        },
      ];
      const handlers = makeManagementHandlers({
        adapters: [copilotAdapter],
        cachedModels: { copilot: models.map(({ id }) => id) },
        routingModelMetadata: { copilot: models },
      });
      const srv = await createTestServer(handlers);
      try {
        const resp = await sendHttpRequest(srv.port, {
          body: {
            provider: 'copilot',
            endpoints: ['/chat/completions'],
            supported_efforts: null,
            ...fields,
          },
        });
        expect(resp.statusCode).toBe(200);
        expect(resp.json).toEqual(wireModel ? {
          status: 'selected',
          provider: 'copilot',
          wire_model: wireModel,
          endpoint: '/chat/completions',
          effort: null,
          tier,
          selection_source: 'tier_fallback',
        } : { status: 'no_eligible_candidate', provider: 'copilot' });
      } finally {
        await srv.close();
      }
    });

    it('excludes models known to require effort from both model-only and verified-omission selection', () => {
      const { getModelReasoning, pinModelReasoning } = require('./model-reasoning');
      const { buildNormalizedCatalogueSnapshot } = require('./routing-catalogue');
      const { selectTierFallbackCandidates } = require('./tier-model-selector');
      const catalogue = buildNormalizedCatalogueSnapshot({
        provider: 'openai',
        discoveredModels: ['gpt-5.4-mini'],
      });
      const [model] = catalogue.models;
      pinModelReasoning(model, { ...getModelReasoning(model, 'openai'), mode: 'required' });
      const options = { catalogue, endpoints: ['/responses'], allowEmptySupportedEfforts: true, requiresTools: true };

      expect(selectTierFallbackCandidates({ ...options, supportedEfforts: null })).toEqual([]);
      expect(selectTierFallbackCandidates({ ...options, supportedEfforts: [] })).toEqual([]);
      expect(selectTierFallbackCandidates({ ...options, supportedEfforts: ['medium'] })).toEqual([
        expect.objectContaining({ wireModel: 'gpt-5.4-mini', effort: 'medium' }),
      ]);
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

        // A caller requiring verified omission cannot also override effort.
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
});
