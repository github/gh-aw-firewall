'use strict';

describe('model body transform composition', () => {
  const originalEnv = { ...process.env };
  const encode = value => Buffer.from(JSON.stringify(value));
  const request = () => ({ method: 'POST', url: '/responses' });

  function load(models = {}) {
    process.env.AWF_MODEL_ALIASES = JSON.stringify({ models });
    let makeModelBodyTransform;
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });
    return makeModelBodyTransform;
  }

  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('AWF_')) delete process.env[key];
    }
    jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  it('keeps alias refresh cooldowns local to each transform and retries at the boundary', async () => {
    const makeTransform = load({ friendly: ['openai/missing', 'copilot/missing'] });
    const refresh = jest.fn();
    const cache = { openai: [], copilot: [] };
    const first = makeTransform('openai', cache, refresh);
    const second = makeTransform('openai', cache, refresh);
    const copilot = makeTransform('copilot', cache, refresh);
    const now = jest.spyOn(Date, 'now').mockReturnValue(1000);
    const body = encode({ model: 'friendly' });

    const firstMiss = first(body, request());
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await firstMiss).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);
    now.mockReturnValue(30_999);
    expect(await first(body, request())).toBeNull();
    expect(refresh).toHaveBeenCalledTimes(1);

    expect(await second(body, request())).toBeNull();
    expect(await copilot(body, request())).toBeNull();
    expect(refresh.mock.calls).toEqual([['openai'], ['openai'], ['copilot']]);

    now.mockReturnValue(31_000);
    expect(await first(body, request())).toBeNull();
    expect(refresh.mock.calls).toEqual([['openai'], ['openai'], ['copilot'], ['openai']]);
  });

  it('re-reads configured providers and cached models after alias refresh', async () => {
    const makeTransform = load({ friendly: ['openai/custom-model'] });
    const cache = { openai: [] };
    let configured = new Set();
    const getConfigured = jest.fn(() => configured);
    const refresh = jest.fn(async () => {
      cache.openai = ['custom-model'];
      configured = new Set(['openai']);
    });
    const transform = makeTransform('openai', cache, refresh, getConfigured);
    const body = encode({ model: 'friendly', input: 'Hello' });
    const req = request();

    expect(JSON.parse(await transform(body, req))).toEqual({
      model: 'custom-model', input: 'Hello',
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(getConfigured.mock.results.map(result => [...result.value])).toEqual([
      [], [], ['openai'],
    ]);
    expect(req.awfModelCandidates).toEqual(['custom-model']);
    expect(req.awfSelectedModelEligibility).toMatchObject({
      provider: 'openai', model: 'custom-model',
    });
    expect(Object.isFrozen(req.awfSelectedModelEligibility)).toBe(true);
    expect(req.awfModelIdentity).toBeDefined();
  });

  it('resolves scoped auto before an explicit Copilot Responses auto override', async () => {
    const makeTransform = load({ auto: ['copilot/override-model'] });
    const refresh = jest.fn();
    const transform = makeTransform(
      'copilot',
      { copilot: ['gpt-5.3-codex', 'override-model'] },
      refresh,
      null,
      () => [{ id: 'gpt-5.3-codex', supportedEndpoints: ['/responses'] }],
      true,
    );
    const req = request();
    const result = await transform(encode({
      model: 'auto', model_provider: 'openai', input: 'Hello',
    }), req);

    expect(JSON.parse(result).model).toBe('gpt-5.3-codex');
    expect(JSON.parse(result)).not.toHaveProperty('model_provider');
    expect(req.awfScopedAuto).toBe(true);
    expect(req.awfModelCandidates).toEqual(['gpt-5.3-codex']);
    expect(req.awfModelCandidateEntries).toEqual([
      expect.objectContaining({ model: 'gpt-5.3-codex' }),
    ]);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('applies the Copilot Responses override before a catalog auto selector', async () => {
    const makeTransform = load({ auto: ['copilot/override-model'] });
    const refresh = jest.fn();
    const transform = makeTransform(
      'copilot', { copilot: ['auto', 'override-model', 'gpt-5.3-codex'] },
      refresh, null,
      () => [{ id: 'gpt-5.3-codex', supportedEndpoints: ['/responses'] }], true,
    );

    const result = await transform(encode({ model: 'auto', input: 'Hello' }), request());

    expect(JSON.parse(result).model).toBe('override-model');
    expect(refresh).not.toHaveBeenCalled();
  });

  it('resolves explicit catalog IDs before ordinary aliases', async () => {
    const makeTransform = load({ 'custom-model': ['openai/other-model'] });
    const refresh = jest.fn();
    const onModelSelectorResolution = jest.fn();
    const transform = makeTransform(
      'openai', { openai: ['custom-model', 'other-model'] }, refresh,
    );
    const req = { ...request(), awfRouting: { onModelSelectorResolution } };
    const result = await transform(encode({ model: 'custom-model' }), req);

    expect(JSON.parse(result).model).toBe('custom-model');
    expect(onModelSelectorResolution).toHaveBeenCalledWith(result);
    expect(req.awfModelCandidates).toEqual(['custom-model']);
    expect(refresh).not.toHaveBeenCalled();
  });

  describe('Copilot request endpoint and wire-API compatibility filtering', () => {
    const mixedRecords = [
      { id: 'claude-haiku-5.5', displayName: 'Claude Haiku 5.5', supportedEndpoints: ['/chat/completions'] },
      { id: 'gpt-5-mini', displayName: 'GPT-5 Mini', supportedEndpoints: ['/responses'] },
      { id: 'gpt-5.4', displayName: 'GPT-5.4', supportedEndpoints: ['/responses', '/chat/completions'] },
      { id: 'gpt-5.3-codex', supportedEndpoints: ['/responses'] },
      { id: 'claude-messages-9', supportedEndpoints: ['/v1/messages'] },
      { id: 'claude-unlisted-endpoints' },
    ];

    function makeCopilotTransform(aliases, {
      models = mixedRecords.map(record => record.id),
      records = mixedRecords,
      refresh = jest.fn(),
      isNativeCopilot = true,
    } = {}) {
      const makeTransform = load(aliases);
      return makeTransform(
        'copilot',
        { copilot: models },
        refresh,
        null,
        () => records,
        isNativeCopilot,
      );
    }

    it.each([
      ['direct alias', 'detection', { detection: ['copilot/*haiku*', 'copilot/gpt-5*mini*'] }],
      ['recursive alias', 'detection', {
        detection: ['haiku', 'mini'],
        haiku: ['copilot/*haiku*'],
        mini: ['copilot/gpt-5*mini*'],
      }],
      ['provider-qualified selector alias', 'detection (copilot)', {
        detection: ['copilot/*haiku*', 'copilot/gpt-5*mini*'],
      }],
      ['spaced selector alias', 'Team Detection', {
        'Team Detection': ['copilot/*haiku*', 'copilot/gpt-5*mini*'],
      }],
      ['custom Copilot Responses auto override', 'auto', {
        auto: ['copilot/*haiku*', 'copilot/gpt-5*mini*'],
      }],
    ])('skips Chat-only claude-haiku-5.5 for %s on /responses with client_metadata', async (_label, model, aliases) => {
      const transform = makeCopilotTransform(aliases);
      const req = {
        method: 'POST',
        url: '/responses',
        awfRuntimePricing: { copilot: mixedRecords },
      };

      const result = await transform(encode({
        model,
        input: 'Check safety',
        client_metadata: { source: 'codex' },
      }), req);

      expect(JSON.parse(result).model).toBe('gpt-5-mini');
      expect(req.awfModelCandidates).toEqual(['gpt-5-mini']);
    });

    it('skips Responses-only models on /chat/completions when request uses Chat-only fields', async () => {
      const transform = makeCopilotTransform({
        coding: ['copilot/gpt-5.3-codex', 'copilot/claude-haiku-5.5'],
      });
      const req = {
        method: 'POST',
        url: '/v1/chat/completions',
        awfRuntimePricing: { copilot: mixedRecords },
      };

      const result = await transform(encode({
        model: 'coding',
        messages: [{ role: 'user', content: 'Hello' }],
        stop: ['\n'],
      }), req);

      expect(JSON.parse(result).model).toBe('claude-haiku-5.5');
      expect(req.awfModelCandidates).toEqual(['claude-haiku-5.5']);
    });

    it('excludes non-Responses/non-Chat advertised endpoints while retaining candidates without endpoint metadata', async () => {
      const transform = makeCopilotTransform({
        check: ['copilot/claude-messages-9', 'copilot/claude-unlisted-endpoints'],
      });
      const req = {
        method: 'POST',
        url: '/responses',
        awfRuntimePricing: { copilot: mixedRecords },
      };

      const result = await transform(encode({
        model: 'check',
        input: 'Hello',
        client_metadata: { source: 'codex' },
      }), req);

      expect(JSON.parse(result).model).toBe('claude-unlisted-endpoints');
      expect(req.awfModelCandidates).toEqual(['claude-unlisted-endpoints']);
    });

    it('does not falsely disqualify translatable Chat-only candidates for Codex apply_patch custom tools', async () => {
      const transform = makeCopilotTransform({
        detection: ['copilot/*haiku*', 'copilot/gpt-5*mini*'],
      });
      const req = {
        method: 'POST',
        url: '/responses',
        awfRuntimePricing: { copilot: mixedRecords },
      };

      const result = await transform(encode({
        model: 'detection',
        input: [
          { role: 'user', content: [{ type: 'input_text', text: 'Patch file' }] },
          { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_1', name: 'apply_patch', input: '*** Begin Patch\n*** End Patch' },
          { type: 'custom_tool_call_output', id: 'ctco_1', call_id: 'call_1', output: 'ok' },
        ],
        tools: [{
          type: 'custom',
          name: 'apply_patch',
          description: 'Apply patch',
          format: { type: 'grammar', syntax: 'lark', definition: 'start: /.+/' },
        }],
      }), req);

      // claude-haiku-5.5 outranks gpt-5-mini by version and remains eligible because
      // apply_patch normalizes to a standard function tool before wire-API translation.
      expect(JSON.parse(result).model).toBe('claude-haiku-5.5');
      expect(req.awfModelCandidates).toEqual(['claude-haiku-5.5', 'gpt-5-mini']);
    });

    it('does not falsely disqualify translatable Responses-only candidates when Chat tool_calls have null type', async () => {
      const transform = makeCopilotTransform({
        codex: ['copilot/gpt-5.3-codex'],
      });
      const req = {
        method: 'POST',
        url: '/chat/completions',
        awfRuntimePricing: { copilot: mixedRecords },
      };

      const result = await transform(encode({
        model: 'codex',
        messages: [
          {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_1', type: null, function: { name: 'read', arguments: '{}' } }],
          },
          { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
        ],
      }), req);

      expect(JSON.parse(result).model).toBe('gpt-5.3-codex');
    });

    it('fails terminally on compatibility exhaustion before automatic model recovery can substitute an unconfigured model', async () => {
      process.env.AWF_MODEL_ALIASES = JSON.stringify({
        models: { detection: ['copilot/*haiku*'] },
      });
      await jest.isolateModulesAsync(async () => {
        const { makeModelBodyTransform } = require('./model-config');
        const { transformRequestBody } = require('./request-body-pipeline');
        const { replaceRuntimeModels, clearRuntimeModels } = require('./runtime-model-catalog');
        const records = [
          {
            id: 'claude-haiku-5.5',
            supportedEndpoints: ['/chat/completions'],
            capabilities: { type: 'chat', supports: { streaming: true, tool_calls: true } },
          },
          {
            id: 'gpt-5.4',
            supportedEndpoints: ['/responses', '/chat/completions'],
            capabilities: { type: 'chat', supports: { streaming: true, tool_calls: true } },
          },
        ];
        replaceRuntimeModels('copilot', records);
        try {
          const refresh = jest.fn();
          const bodyTransform = makeModelBodyTransform(
            'copilot',
            { copilot: records.map(record => record.id) },
            refresh,
            null,
            () => records,
            true,
          );
          const req = {
            method: 'POST',
            url: '/responses',
            awfModelCatalogAuthoritative: true,
            awfRuntimePricing: { copilot: records },
          };

          await expect(transformRequestBody(
            encode({ model: 'detection', input: 'Check safety', client_metadata: { source: 'codex' } }),
            'copilot',
            req,
            'req-exhausted',
            bodyTransform,
          )).rejects.toMatchObject({
            statusCode: 400,
            code: 'model_endpoint_incompatible',
            type: 'invalid_request_error',
          });
          expect(req.awfModelFallback).toBeUndefined();
          expect(refresh).toHaveBeenCalledTimes(1);
        } finally {
          clearRuntimeModels();
        }
      });
    });

    it('fails terminally for exhausted selector aliases and keeps 503 for custom Copilot Responses auto overrides', async () => {
      const onlyHaiku = [mixedRecords[0], mixedRecords[2]];
      const selectorTransform = makeCopilotTransform(
        { detection: ['copilot/*haiku*'] },
        { models: onlyHaiku.map(r => r.id), records: onlyHaiku },
      );
      const req = {
        method: 'POST',
        url: '/responses',
        awfRuntimePricing: { copilot: onlyHaiku },
      };

      await expect(selectorTransform(encode({
        model: 'detection (copilot)',
        input: 'Check safety',
        client_metadata: { source: 'codex' },
      }), req)).rejects.toMatchObject({
        statusCode: 400,
        code: 'unsupported_model_selector',
      });

      const autoTransform = makeCopilotTransform(
        { auto: ['copilot/*haiku*'] },
        { models: onlyHaiku.map(r => r.id), records: onlyHaiku },
      );
      await expect(autoTransform(encode({
        model: 'auto',
        input: 'Check safety',
        client_metadata: { source: 'codex' },
      }), req)).rejects.toMatchObject({
        statusCode: 503,
        code: 'copilot_auto_responses_model_unavailable',
        type: 'service_unavailable',
      });
    });

    it('fails terminally for selector aliases when all policy-permitted candidates fail endpoint compatibility', async () => {
      process.env.AWF_ALLOWED_MODELS = JSON.stringify(['claude-haiku-5.5']);
      const transform = makeCopilotTransform({
        detection: ['copilot/*haiku*', 'copilot/gpt-5*mini*'],
      });
      const req = {
        method: 'POST',
        url: '/responses',
        awfRuntimePricing: { copilot: mixedRecords },
      };

      await expect(transform(encode({
        model: 'detection (copilot)',
        input: 'Check safety',
        client_metadata: { source: 'codex' },
      }), req)).rejects.toMatchObject({
        statusCode: 400,
        code: 'unsupported_model_selector',
      });
    });

    it('preserves direct explicit model IDs and display-name matches without silent rewriting', async () => {
      process.env.AWF_MODEL_ALIASES = JSON.stringify({
        models: { 'claude-haiku-5.5': ['copilot/gpt-5-mini'] },
      });
      await jest.isolateModulesAsync(async () => {
        const { makeModelBodyTransform } = require('./model-config');
        const { transformRequestBody } = require('./request-body-pipeline');
        const { replaceRuntimeModels, clearRuntimeModels } = require('./runtime-model-catalog');
        replaceRuntimeModels('copilot', mixedRecords);
        try {
          const bodyTransform = makeModelBodyTransform(
            'copilot',
            { copilot: mixedRecords.map(r => r.id) },
            jest.fn(),
            null,
            () => mixedRecords,
            true,
          );
          const req = {
            method: 'POST',
            url: '/responses',
            awfRuntimePricing: { copilot: mixedRecords },
          };

          for (const explicitModel of ['claude-haiku-5.5', 'Claude Haiku 5.5', 'Claude Haiku 5.5 (copilot)']) {
            await expect(transformRequestBody(
              encode({ model: explicitModel, input: 'Hi', client_metadata: { source: 'codex' } }),
              'copilot',
              { ...req },
              'req-direct',
              bodyTransform,
            )).rejects.toMatchObject({
              statusCode: 400,
              code: 'unsupported_wire_api_feature',
              feature: 'client_metadata',
            });
          }
        } finally {
          clearRuntimeModels();
        }
      });
    });

    it('keeps non-Copilot providers and non-request alias checks unchanged', async () => {
      const makeTransform = load({ detection: ['openai/claude-haiku-5.5'] });
      const openaiTransform = makeTransform(
        'openai',
        { openai: ['claude-haiku-5.5'] },
        jest.fn(),
        null,
        () => [{ id: 'claude-haiku-5.5', supportedEndpoints: ['/chat/completions'] }],
      );
      const openaiResult = await openaiTransform(encode({
        model: 'detection',
        input: 'Hi',
        client_metadata: { source: 'codex' },
      }), { method: 'POST', url: '/responses' });
      expect(JSON.parse(openaiResult).model).toBe('claude-haiku-5.5');

      const { filterResolvableAliases, resolveModel } = require('./model-resolver');
      const resolvable = filterResolvableAliases(
        { detection: ['copilot/*haiku*'] },
        { copilot: ['claude-haiku-5.5'] },
        new Set(['copilot']),
      );
      expect(resolvable).toHaveProperty('detection');
      expect(resolveModel(
        'detection',
        { detection: ['copilot/*haiku*'] },
        { copilot: ['claude-haiku-5.5'] },
        'copilot',
      ).resolvedModel).toBe('claude-haiku-5.5');
    });
  });
});
