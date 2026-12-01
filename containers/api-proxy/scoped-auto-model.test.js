'use strict';

const { parseScopedAutoRequest, rewriteScopedAutoRequest, reflectScopedAuto } = require('./scoped-auto-model');
const { createBodyHandler } = require('./body-handler');
const { createCopilotAdapter } = require('./providers/copilot');
const { createAnthropicAdapter } = require('./providers/anthropic');
const { createOpenAIAdapter } = require('./providers/openai');
const { buildNormalizedCatalogueSnapshot } = require('./routing-catalogue');
const { selectTierFallbackCandidates } = require('./tier-model-selector');

const records = [
  { id: 'gpt-6.2-sol', supportedEndpoints: ['/responses', '/chat/completions'], supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { id: 'gpt-5.3-codex', supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'] },
  { id: 'claude-sonnet-4.5', supportedEndpoints: ['/v1/messages', '/chat/completions'] },
  { id: 'claude-sonnet-4.6', supportedEndpoints: ['/v1/messages', '/chat/completions'], supportedReasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'claude-opus-5', supportedEndpoints: ['/v1/messages'], supportedReasoningEfforts: ['low', 'medium', 'high', 'max'] },
  { id: 'claude-haiku-4.5', supportedEndpoints: ['/v1/messages'], capabilities: { supports: { reasoningEffort: false } } },
  { id: 'claude-sonnet-6', supportedEndpoints: ['/chat/completions'] },
  { id: 'claude-sonnet-7' },
  { id: 'claude-sonnet-8', supportedEndpoints: ['/messages'], modelPickerEnabled: false },
  { id: 'gemini-3-pro', supportedEndpoints: ['chat_completions'] },
];
const models = records.map(record => record.id);
const encode = value => Buffer.from(JSON.stringify(value));
const messagesRequest = () => ({ method: 'POST', url: '/v1/messages?beta=true' });

describe('provider-scoped automatic selection', () => {
  function resolve(body, options = {}) {
    const provider = options.provider || 'copilot';
    const selection = parseScopedAutoRequest(encode(body), options.req || messagesRequest(), provider);
    return rewriteScopedAutoRequest(
      selection, provider, options.models || models, options.records || records, options.policy, options.selectorOptions,
    );
  }

  it.each(['auto', 'copilot/auto', 'COPILOT/AUTO'])('selects the top coding-tier Messages Sonnet with medium effort for %s', model => {
    const result = resolve({ model, model_provider: 'anthropic', messages: [], max_tokens: 100 });
    expect(JSON.parse(result.body)).toEqual({
      model: 'claude-sonnet-4.6',
      output_config: { effort: 'medium' },
      messages: [],
      max_tokens: 100,
    });
    expect(result.candidates).toEqual([
      'claude-sonnet-4.6', 'claude-sonnet-4.5', 'claude-opus-5', 'claude-haiku-4.5',
    ]);
    expect(result.candidateEntries).toEqual([
      { model: 'claude-sonnet-4.6', wireModel: 'claude-sonnet-4.6', effort: 'medium' },
      { model: 'claude-sonnet-4.5', wireModel: 'claude-sonnet-4.5', effort: null },
      { model: 'claude-opus-5', wireModel: 'claude-opus-5', effort: 'medium' },
      { model: 'claude-haiku-4.5', wireModel: 'claude-haiku-4.5', effort: null },
    ]);
  });

  it('preserves the exact query suffix on every effort-compatible retry candidate', () => {
    const suffix = '?effort=high&custom=a%2Fb';
    const result = resolve({ model: `copilot/auto${suffix}`, model_provider: 'anthropic' });
    expect(result.resolvedModel).toBe(`claude-sonnet-4.6${suffix}`);
    expect(result.candidates).toEqual([`claude-sonnet-4.6${suffix}`, `claude-opus-5${suffix}`]);
    expect(result.candidates.every(model => model.endsWith(suffix))).toBe(true);
    expect(JSON.parse(result.body)).not.toHaveProperty('output_config');
  });

  it('prefers Opus, then Haiku when no Sonnet is eligible', () => {
    const body = { model: 'auto', model_provider: 'anthropic' };
    const opus = resolve(body, { policy: { disallowedModels: ['*sonnet*'] } });
    expect(opus.resolvedModel).toBe('claude-opus-5');
    expect(JSON.parse(opus.body).output_config).toEqual({ effort: 'medium' });
    const haiku = resolve(body, { policy: { disallowedModels: ['*sonnet*', '*opus*'] } });
    expect(haiku.resolvedModel).toBe('claude-haiku-4.5');
    expect(JSON.parse(haiku.body)).not.toHaveProperty('output_config');
  });

  it.each([
    ['anthropic', '/chat/completions', 'claude-sonnet-4.6'],
    ['openai', '/v1/chat/completions/', 'gpt-6.2-sol'],
    ['openai', '/v1/responses', 'gpt-6.2-sol'],
    ['google', '/chat/completions', 'gemini-3-pro'],
  ])('selects %s in coding-tier order within the requested protocol %s', (model_provider, url, expected) => {
    expect(resolve({ model: 'auto', model_provider }, {
      req: { method: 'POST', url },
    }).resolvedModel).toBe(expected);
  });

  it.each(['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-6.1-terra'])(
    'keeps native %s eligible for plain Chat Completions requests and gates tool requests on the reviewed fact',
    (modelId) => {
      const { lookupExactModelProtocolToolCalls } = require('./model-api-mapping');
      const chatSupportsTools = lookupExactModelProtocolToolCalls(modelId, 'openai', 'chat-completions') === 'supported';
      const plain = resolve({
        model: 'auto',
        model_provider: 'openai',
        messages: [{ role: 'user', content: 'Hello' }],
      }, {
        provider: 'openai',
        req: { method: 'POST', url: '/v1/chat/completions' },
        models: [modelId],
        records: [],
      });
      expect(JSON.parse(plain.body)).toMatchObject({ model: modelId, reasoning_effort: 'medium' });

      for (const toolFields of [
        { tools: [{ type: 'function', function: { name: 'read_file' } }] },
        { functions: [{ name: 'read_file', parameters: { type: 'object' } }] },
        { messages: [{ role: 'assistant', function_call: { name: 'read_file', arguments: '{}' } }, { role: 'function', name: 'read_file', content: 'ok' }] },
      ]) {
        const withTools = resolve({
          model: 'auto',
          model_provider: 'openai',
          messages: [{ role: 'user', content: 'Read file' }],
          ...toolFields,
        }, {
          provider: 'openai',
          req: { method: 'POST', url: '/v1/chat/completions' },
          models: [modelId],
          records: [],
        });
        if (chatSupportsTools) {
          expect(JSON.parse(withTools.body)).toMatchObject({ model: modelId, reasoning_effort: 'medium' });
        } else {
          expect(withTools).toBeNull();
        }
      }
    },
  );

  it('allows non-Codex-named Responses models such as gpt-6.2-sol even with custom tools', () => {
    const result = resolve({
      model: 'auto', model_provider: 'openai', tools: [{ type: 'custom', name: 'apply_patch' }],
    }, { req: { method: 'POST', url: '/responses' } });
    expect(result.resolvedModel).toBe('gpt-6.2-sol');
    expect(result.candidates).toEqual(['gpt-6.2-sol', 'gpt-5.3-codex']);
    expect(JSON.parse(result.body).reasoning).toEqual({ effort: 'medium' });
  });

  it('matches POST /select-model tier order parity for scoped-auto', () => {
    const catalogue = buildNormalizedCatalogueSnapshot({
      provider: 'copilot',
      discoveredModels: models,
      runtimeModels: records,
    });
    const selectorRanked = selectTierFallbackCandidates({
      catalogue,
      candidateModels: ['gpt-*'],
      endpoints: ['/responses'],
      allowNoEffort: true,
      objective: 'default',
    });
    const scoped = resolve(
      { model: 'auto', model_provider: 'openai', input: 'Hello' },
      { req: { method: 'POST', url: '/responses' } },
    );
    expect(scoped.candidates).toEqual(selectorRanked.map(entry => entry.wireModel));
    expect(scoped.candidateEntries.map(entry => entry.effort)).toEqual(
      selectorRanked.map(entry => entry.effort),
    );
  });

  it('preserves deployment-local custom-host selection without effort metadata and enforces effort evidence on overrides', () => {
    const customScope = {
      provider: 'openai',
      channel: 'native-api',
      deployment: 'https://router.example.com',
    };
    const customRecords = [
      { id: 'gpt-6.2-sol', scope: customScope, supportedEndpoints: ['/responses'] },
      { id: 'gpt-5.3-codex', scope: customScope, supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['high'] },
    ];
    const customModels = customRecords.map(r => r.id);

    // Plain auto selects newest standard model with effort omitted when deployment omits effort metadata.
    const plain = resolve(
      { model: 'auto', model_provider: 'openai', input: 'Hello' },
      {
        provider: 'openai',
        req: { method: 'POST', url: '/responses' },
        models: customModels,
        records: customRecords,
        selectorOptions: { scope: customScope },
      },
    );
    expect(plain.resolvedModel).toBe('gpt-6.2-sol');
    expect(JSON.parse(plain.body)).not.toHaveProperty('reasoning');

    // Explicit ?effort=high requires deployment-local effort evidence (does not inherit native OpenAI facts).
    const explicit = resolve(
      { model: 'auto?effort=high', model_provider: 'openai', input: 'Hello' },
      {
        provider: 'openai',
        req: { method: 'POST', url: '/responses' },
        models: customModels,
        records: customRecords,
        selectorOptions: { scope: customScope },
      },
    );
    expect(explicit.resolvedModel).toBe('gpt-5.3-codex?effort=high');
    expect(explicit.candidates).toEqual(['gpt-5.3-codex?effort=high']);

    // Custom host without live endpoint evidence fails clearly (never inherits native-protocols.json).
    const noEndpoints = resolve(
      { model: 'auto', model_provider: 'openai', input: 'Hello' },
      {
        provider: 'openai',
        req: { method: 'POST', url: '/responses' },
        models: ['gpt-6.2-sol'],
        records: [{ id: 'gpt-6.2-sol' }],
        selectorOptions: { scope: customScope },
      },
    );
    expect(noEndpoints).toBeNull();
  });

  it('allows plain scoped auto on a custom Copilot host with unrelated capabilities.supports flags while still requiring effort evidence for overrides', () => {
    const customCopilotScope = {
      provider: 'copilot',
      channel: 'copilot-api',
      deployment: 'https://byok.example.com',
    };
    const customRecords = [{
      id: 'claude-sonnet-4.6',
      scope: customCopilotScope,
      supportedEndpoints: ['/v1/messages'],
      capabilities: { type: 'chat', supports: { tool_calls: true } },
    }];

    const plain = resolve(
      { model: 'auto', model_provider: 'anthropic', messages: [] },
      {
        provider: 'copilot',
        req: messagesRequest(),
        models: ['claude-sonnet-4.6'],
        records: customRecords,
        selectorOptions: { scope: customCopilotScope },
      },
    );
    expect(plain.resolvedModel).toBe('claude-sonnet-4.6');
    expect(JSON.parse(plain.body)).not.toHaveProperty('output_config');

    const explicitEffort = resolve(
      { model: 'auto?effort=high', model_provider: 'anthropic', messages: [] },
      {
        provider: 'copilot',
        req: messagesRequest(),
        models: ['claude-sonnet-4.6'],
        records: customRecords,
        selectorOptions: { scope: customCopilotScope },
      },
    );
    expect(explicitEffort).toBeNull();
  });

  it('preserves Gemini custom-target scoped selection and reflection when live endpoints are advertised', () => {
    const geminiScope = {
      provider: 'gemini',
      channel: 'native-api',
      deployment: 'https://gemini-proxy.example.com',
    };
    const geminiRecords = [
      { id: 'gemini-3-pro', scope: geminiScope, supportedEndpoints: ['/chat/completions'] },
    ];
    const reflected = reflectScopedAuto('gemini', ['gemini-3-pro'], geminiRecords, null, { scope: geminiScope });
    expect(reflected.candidates.google['chat/completions']).toEqual(['gemini-3-pro']);

    const rewritten = resolve(
      { model: 'auto', model_provider: 'google', messages: [] },
      {
        provider: 'gemini',
        req: { method: 'POST', url: '/chat/completions' },
        models: ['gemini-3-pro'],
        records: geminiRecords,
        selectorOptions: { scope: geminiScope },
      },
    );
    expect(rewritten.resolvedModel).toBe('gemini-3-pro');
  });

  it('does not accept metadata for a model absent from this backend inventory', () => {
    expect(resolve({ model: 'auto', model_provider: 'anthropic' }, {
      models: ['gpt-6.2-sol'],
    })).toBeNull();
  });

  it('does not infer Messages compatibility from a Claude model ID', () => {
    expect(resolve({ model: 'auto', model_provider: 'anthropic' }, {
      records: records.filter(record => !record.supportedEndpoints?.includes('/v1/messages')),
    })).toBeNull();
  });

  it('applies backend-qualified concrete model policy rather than policy for the auto sentinel', () => {
    expect(resolve({ model: 'auto', model_provider: 'anthropic' }, {
      policy: { allowedModels: ['copilot/claude-*'], disallowedModels: ['*sonnet*'] },
    }).resolvedModel).toBe('claude-opus-5');
  });

  it.each([
    { model: 'auto', model_provider: 'copilot' },
    { model: 'auto', model_provider: '__proto__' },
    { model: 'auto', model_provider: '' },
    { model: 'auto', model_provider: null },
    { model: 'auto', model_provider: ['anthropic'] },
    { model: 'claude-sonnet-4.6', model_provider: 'anthropic' },
    { model_provider: 'anthropic' },
  ])('rejects malformed picker requests: %j', body => {
    expect(() => parseScopedAutoRequest(encode(body), messagesRequest(), 'copilot')).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'invalid_scoped_auto_request' }),
    );
  });

  it.each([
    { model: 'auto?effort=turbo', model_provider: 'anthropic', messages: [] },
    { model: 'auto?effort=high', model_provider: 'anthropic', output_config: { effort: 'low' }, messages: [] },
  ])('rejects invalid or conflicting scoped-auto effort with HTTP 400: %j', body => {
    expect(() => resolve(body)).toThrow(
      expect.objectContaining({ statusCode: 400, code: 'invalid_reasoning_effort' }),
    );
  });

  it.each([
    { method: 'GET', url: '/v1/messages' },
    { method: 'POST', url: '/auto' },
    { method: 'POST', url: '/v1/messages/count_tokens' },
  ])('rejects unsupported request surfaces: %j', req => {
    expect(() => parseScopedAutoRequest(
      encode({ model: 'auto', model_provider: 'anthropic' }), req, 'copilot',
    )).toThrow(expect.objectContaining({ statusCode: 400, code: 'unsupported_scoped_auto_endpoint' }));
  });

  it.each(['auto', 'copilot/auto', 'gpt-6.2-sol'])('leaves existing unscoped %s behavior alone', model => {
    expect(parseScopedAutoRequest(encode({ model }), messagesRequest(), 'copilot')).toBeNull();
  });

  it('exposes a picker contract separately from concrete model IDs', () => {
    const reflection = reflectScopedAuto('copilot', models, records, { disallowedModels: ['*sonnet*'] });
    expect(reflection).toMatchObject({
      model: 'auto',
      constraint_field: 'model_provider',
      model_providers: ['anthropic', 'openai', 'google'],
      preserves_backend: true,
      requires_advertised_endpoints: true,
    });
    expect(reflection.candidates.anthropic.messages).toEqual(['claude-opus-5', 'claude-haiku-4.5']);
    expect(reflection.candidates.openai.messages).toEqual([]);
    expect(models).not.toContain('auto');
  });
});

describe('scoped auto request pipeline', () => {
  const originalEnv = { ...process.env };
  let makeModelBodyTransform;

  beforeEach(() => {
    delete process.env.AWF_MODEL_ALIASES;
    delete process.env.AWF_ALLOWED_MODELS;
    delete process.env.AWF_DISALLOWED_MODELS;
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });
  });

  afterEach(() => { process.env = { ...originalEnv }; });

  function transformFor(provider, cache, refresh = jest.fn(), getRecords = () => records) {
    return makeModelBodyTransform(provider, cache, refresh, () => new Set([provider]), getRecords);
  }

  it.each(['copilot', 'openai', 'anthropic'])('retains the configured %s backend and credentials for Claude selection', async provider => {
    const customScope = {
      provider,
      channel: provider === 'copilot' ? 'copilot-api' : 'native-api',
      deployment: 'https://router.example.com',
    };
    const scopedRecords = records.map(record => ({ ...record, scope: customScope }));
    const bodyTransform = transformFor(provider, { [provider]: models }, jest.fn(), () => scopedRecords);
    const adapters = {
      copilot: () => createCopilotAdapter({
        COPILOT_PROVIDER_API_KEY: 'test-key',
        COPILOT_API_TARGET: 'router.example.com',
      }, { bodyTransform }),
      openai: () => createOpenAIAdapter({
        OPENAI_API_KEY: 'test-key', OPENAI_API_TARGET: 'router.example.com',
      }, { bodyTransform }),
      anthropic: () => createAnthropicAdapter({
        ANTHROPIC_API_KEY: 'test-key', ANTHROPIC_API_TARGET: 'router.example.com',
      }, { bodyTransform }),
    };
    const adapter = adapters[provider]();
    const req = {
      ...messagesRequest(),
      headers: {},
      awfFallbackTarget: { targetHost: 'router.example.com', targetScheme: 'https' },
    };
    const originalHeaders = adapter.getAuthHeaders(req);
    const { transformRequestBody } = createBodyHandler({ handleRequestError() {}, otel: {} });
    const result = await transformRequestBody(
      encode({ model: `${provider}/auto?effort=high`, model_provider: 'anthropic', messages: [] }),
      provider, req, 'test-scoped-auto', adapter.getBodyTransform(),
    );
    expect(JSON.parse(result.body).model).toBe('claude-sonnet-4.6?effort=high');
    expect(JSON.parse(result.body)).not.toHaveProperty('model_provider');
    expect(adapter.getTargetHost(req)).toBe('router.example.com');
    expect(adapter.getAuthHeaders(req)).toEqual(originalHeaders);
    expect(req.awfScopedAuto).toBe(true);
    expect(req.awfModelCandidates[0]).toBe('claude-sonnet-4.6?effort=high');
    expect(req.awfModelCandidateEntries[0]).toEqual({
      model: 'claude-sonnet-4.6?effort=high',
      wireModel: 'claude-sonnet-4.6',
      effort: 'high',
    });
  });

  it('refreshes this backend once when inventory is unavailable', async () => {
    const cache = { copilot: null, anthropic: models };
    const refresh = jest.fn(async provider => { cache[provider] = models; });
    const result = await transformFor('copilot', cache, refresh)(
      encode({ model: 'auto', model_provider: 'anthropic' }), messagesRequest(),
    );
    expect(JSON.parse(result).model).toBe('claude-sonnet-4.6');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledWith('copilot');
  });

  it('fails closed despite aliases and fallback when no compatible model is available', async () => {
    process.env.AWF_MODEL_ALIASES = JSON.stringify({ models: { auto: ['copilot/gpt-*'] } });
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });
    const refresh = jest.fn();
    const transform = transformFor('copilot', { copilot: ['gpt-6.2-sol'], anthropic: models }, refresh);
    await expect(transform(
      encode({ model: 'auto', model_provider: 'anthropic' }), messagesRequest(),
    )).rejects.toMatchObject({
      statusCode: 503,
      code: 'scoped_auto_model_unavailable',
      message: expect.stringContaining('configured copilot backend'),
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
