'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const { lookupModelRoutingMetadata } = require('./model-api-mapping');
const { resolveModelReasoning, getModelReasoning, getRequestReasoning, assessReasoningEffort } = require('./model-reasoning');
const { normalizeModel } = require('./routing-catalogue');
const { buildRoutingCandidates, getModelRoutingChoices } = require('./routing-candidates');
const { orderFallbackChoices } = require('./routing-fallback-order');
const { preflightClassifierRequest } = require('./routing-classifier');
const { validateReasoningEffort } = require('./reasoning-effort-validation');
const { clearRuntimeModels, replaceRuntimeModels } = require('./runtime-model-catalog');

const miniEfforts = ['none', 'low', 'medium', 'high', 'xhigh'];

afterEach(() => clearRuntimeModels());

describe('reviewed native exact-model reasoning and context', () => {
  test.each(['gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17'])('%s has independently reviewed mini facts', model => {
    expect(lookupModelRoutingMetadata(model, 'openai')).toMatchObject({
      reasoningEfforts: miniEfforts, contextWindowTokens: 400_000,
    });
    const decision = resolveModelReasoning(model, 'openai', { records: [] });
    const normalized = normalizeModel(model, undefined, 'openai');
    expect(getModelReasoning(normalized, 'openai')).toEqual(decision);
    expect(normalized.contextWindow).toBe(400_000);
    expect(decision).toMatchObject({
      support: 'supported', mode: 'optional', default: 'none', selectableEfforts: miniEfforts,
    });
    expect(getModelRoutingChoices(normalized, 'openai')).toEqual(
      miniEfforts.map(effort => ({ effort, protocol: 'responses' })),
    );
    for (const effort of miniEfforts) {
      const body = Buffer.from(JSON.stringify({ model, reasoning: { effort } }));
      const original = Buffer.from(body);
      expect(() => validateReasoningEffort(body, 'openai', '/v1/responses', {})).not.toThrow();
      expect(body).toEqual(original);
      expect(assessReasoningEffort(decision, effort, { automatic: true }).admitted).toBe(true);
    }
    for (const effort of ['minimal', 'max', 'future']) {
      expect(() => validateReasoningEffort(Buffer.from(JSON.stringify({
        model, reasoning: { effort },
      })), 'openai', '/v1/responses', {})).toThrow(expect.objectContaining({
        code: 'unsupported_reasoning_effort', statusCode: 400,
      }));
      expect(assessReasoningEffort(decision, effort, { automatic: true }).admitted).toBe(false);
    }
    const omitted = Buffer.from(JSON.stringify({ model, input: 'hello' }));
    expect(() => validateReasoningEffort(omitted, 'openai', '/v1/responses', {})).not.toThrow();
    expect(JSON.parse(omitted)).not.toHaveProperty('reasoning');
    expect(assessReasoningEffort(decision, undefined, { automatic: true }).admitted).toBe(true);
  });

  test.each([
    'gpt-5.4-pro', 'gpt-5.4-nano', 'gpt-5.4-mini-pro', 'gpt-5.4-mini-cyber',
    'gpt-5.4-mini-research', 'gpt-5.4-mini-preview', 'gpt-5.4-mini-nano',
    'gpt-5.4-mini-2099-01-01', 'gpt-5.4-2099-01-01',
    'gpt-5.5-pro', 'gpt-5.6-cyber',
  ])('%s cannot borrow base or mini routing facts', model => {
    expect(lookupModelRoutingMetadata(model, 'openai')).toBeNull();
    const normalized = normalizeModel(model, undefined, 'openai');
    expect(normalized).not.toHaveProperty('contextWindow');
    expect(getModelRoutingChoices(normalized, 'openai')).toEqual([]);
    const decision = resolveModelReasoning(model, 'openai', { records: [] });
    expect(decision.support).toBe('absent');
    expect(assessReasoningEffort(decision, 'future').admitted).toBe(true);
    expect(assessReasoningEffort(decision, 'high', { automatic: true }).admitted).toBe(false);
  });

  test.each([
    ['claude-opus-4-6', ['low', 'medium', 'high', 'max']],
    ['claude-opus-4-7', ['low', 'medium', 'high', 'xhigh', 'max']],
    ['claude-opus-4-8', ['low', 'medium', 'high', 'xhigh', 'max']],
  ])('%s uses revision-specific native evidence', (model, efforts) => {
    const normalized = normalizeModel(model, undefined, 'anthropic');
    const decision = getModelReasoning(normalized, 'anthropic');
    expect(decision).toMatchObject({
      support: 'supported', mode: 'optional', default: 'high', selectableEfforts: efforts,
    });
    expect(normalized.contextWindow).toBe(1_000_000);
    expect(getModelRoutingChoices(normalized, 'anthropic')).toEqual(
      efforts.map(effort => ({ effort, protocol: 'messages' })),
    );
    for (const effort of [...efforts, undefined]) {
      const body = Buffer.from(JSON.stringify({ model, max_tokens: 1024, output_config: { effort } }));
      const original = Buffer.from(body);
      expect(() => validateReasoningEffort(body, 'anthropic', '/v1/messages', {})).not.toThrow();
      expect(body).toEqual(original);
    }
    for (const effort of ['none', 'minimal', 'future', ...(model.endsWith('-6') ? ['xhigh'] : [])]) {
      expect(() => validateReasoningEffort(Buffer.from(JSON.stringify({
        model, output_config: { effort },
      })), 'anthropic', '/v1/messages', {})).toThrow(expect.objectContaining({
        code: 'unsupported_reasoning_effort',
      }));
    }
  });

  test.each([
    'claude-opus-4-6-20990101', 'claude-opus-4-7-20990101', 'claude-opus-4-8-20990101',
    'claude-opus-4-9', 'claude-opus-4-8-preview', 'claude-opus-4-8-fast',
    'claude-opus-4.8', 'claude-opus-4.7', 'claude-opus-4.6',
  ])('%s has no newly inferred native alias or revision', model => {
    expect(lookupModelRoutingMetadata(model, 'anthropic')).toBeNull();
    expect(resolveModelReasoning(model, 'anthropic', { records: [] }).support).toBe('absent');
    expect(getModelRoutingChoices(normalizeModel(model, undefined, 'anthropic'), 'anthropic')).toEqual([]);
  });

  test('unreviewed active models retain unknown mode/default and provider observations override maintained lists', () => {
    const base = resolveModelReasoning('gpt-5.4', 'openai', { records: [] });
    expect(base.mode).toBe('unknown');
    expect(base).not.toHaveProperty('default');
    const unknown = resolveModelReasoning('gpt-5.4-mini', 'openai', {
      records: [{ id: 'gpt-5.4-mini', supportedReasoningEfforts: 'unverified' }],
    });
    expect(unknown).toMatchObject({ support: 'unknown', mode: 'unknown', selectableEfforts: [] });
    expect(unknown).not.toHaveProperty('default');
    expect(assessReasoningEffort(unknown, 'high').admitted).toBe(true);
    expect(assessReasoningEffort(unknown, 'high', { automatic: true }).admitted).toBe(false);
    const forbidden = resolveModelReasoning('gpt-5.4-mini', 'openai', {
      records: [{ id: 'gpt-5.4-mini', supportedReasoningEfforts: [] }],
    });
    expect(forbidden).toMatchObject({ support: 'unsupported', mode: 'forbidden' });
    expect(forbidden).not.toHaveProperty('default');
    expect(assessReasoningEffort(forbidden, 'high').admitted).toBe(false);
  });

  test.each(['copilot', 'openrouter', 'anthropic'])('mini facts do not cross into %s', provider => {
    const normalized = normalizeModel('gpt-5.4-mini', undefined, provider);
    expect(getModelReasoning(normalized, provider).support).toBe('absent');
    expect(normalized).not.toHaveProperty('contextWindow');
    expect(getModelRoutingChoices(normalized, provider)).toEqual([]);
  });

  test.each([
    ['gpt-5.4', { provider: 'openai', channel: 'native-api', deployment: 'custom' }],
    ['gpt-5.4-mini', { provider: 'openai', channel: 'native-api', deployment: 'custom' }],
    ['gpt-5.4-mini', { provider: 'openai', channel: 'copilot-api' }],
  ])('%s native reasoning, context, and endpoints do not leak into scope %j', (model, scope) => {
    const normalized = normalizeModel(model, undefined, 'openai', scope);
    expect(getModelReasoning(normalized, 'openai').support).toBe('absent');
    expect(normalized).not.toHaveProperty('contextWindow');
    expect(normalized).not.toHaveProperty('protocols');
    const observed = normalizeModel(model, {
      capabilities: { limits: { max_context_window_tokens: 12345 } },
    }, 'openai', scope);
    expect(observed.contextWindow).toBe(12345);
    expect(observed).not.toHaveProperty('protocols');
  });

  test('request and selection pins survive provider refresh without changing maintained facts', () => {
    const model = 'gpt-5.4-mini';
    const req = {};
    const pinned = getRequestReasoning(model, 'openai', {}, req);
    const selected = normalizeModel(model, undefined, 'openai');
    replaceRuntimeModels('openai', [{ id: model, supportedReasoningEfforts: ['low'] }]);
    expect(getRequestReasoning(model, 'openai', undefined, req)).toBe(pinned);
    expect(getModelReasoning(selected, 'openai')).toEqual(pinned);
    expect(getRequestReasoning(model, 'openai').supportedEfforts).toEqual(['low']);
    expect(getRequestReasoning(model, 'openai', undefined, { awfReasoning: pinned })).toBe(pinned);
    expect(selected.contextWindow).toBe(400_000);
  });

  test.each([
    ['gpt-6.2-sol', ['low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'unknown', undefined],
    ['gpt-6.2-astra', ['low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'unknown', undefined],
    ['gpt-6.1-terra', ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'optional', 'medium'],
    ['gpt-6.1-sol', ['low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'optional', 'medium'],
    ['gpt-6-astra', ['low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'unknown', undefined],
    ['gpt-6-sol', ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'optional', 'medium'],
    ['gpt-6-luna', ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'optional', 'medium'],
    ['gpt-5.6', ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'optional', 'medium'],
    ['gpt-5.6-sol', ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'optional', 'medium'],
    ['gpt-5.6-terra', ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'optional', 'medium'],
    ['gpt-5.6-luna', ['none', 'low', 'medium', 'high', 'xhigh', 'max'], 1_050_000, 'optional', 'medium'],
    ['gpt-5.5', ['none', 'low', 'medium', 'high', 'xhigh'], 1_050_000, 'optional', 'medium'],
    ['gpt-5.3-codex', ['low', 'medium', 'high', 'xhigh'], 400_000, 'unknown', undefined],
  ])('%s enters the native OpenAI automatic pool with verified medium fallback effort', (
    model, efforts, contextWindowTokens, mode, defaultEffort,
  ) => {
    const normalized = normalizeModel(model, undefined, 'openai');
    expect(normalized.contextWindow).toBe(contextWindowTokens);
    const decision = getModelReasoning(normalized, 'openai');
    expect(decision).toMatchObject({ support: 'supported', mode, selectableEfforts: efforts });
    if (defaultEffort === undefined) expect(decision).not.toHaveProperty('default');
    else expect(decision.default).toBe(defaultEffort);

    const pool = buildRoutingCandidates({
      catalogue: { provider: 'openai', configured: true, discovery: 'complete', models: [normalized] },
    });
    expect(pool.choices.map(choice => choice.effort)).toEqual([...efforts].sort());
    const fallback = orderFallbackChoices(pool);
    expect(fallback).toHaveLength(1);
    expect(fallback[0]).toMatchObject({
      wireModel: model,
      choice: { model: `openai/${model}`, effort: 'medium' },
    });
  });

  test.each([
    'gpt-6.2-sol-pro', 'gpt-6.2-sol-healthcare', 'gpt-6.2-astra-healthcare',
    'gpt-6.1-sol-healthcare', 'gpt-6-astra-healthcare', 'gpt-6-cyber',
    'gpt-6-luna-decisions', 'gpt-6.2-sol-2099-01-01', 'gpt-5.3-codex-2099-01-01',
    'gpt-5.6-cyber', 'gpt-5.5-pro', 'gpt-5.4-nano',
  ])('unreviewed variant %s sharing a prefix stays excluded from native OpenAI automatic selection', model => {
    expect(lookupModelRoutingMetadata(model, 'openai')).toBeNull();
    const normalized = normalizeModel(model, undefined, 'openai');
    expect(getModelRoutingChoices(normalized, 'openai')).toEqual([]);
    const decision = resolveModelReasoning(model, 'openai', { records: [] });
    expect(decision.support).toBe('absent');
    expect(assessReasoningEffort(decision, 'medium', { automatic: true }).admitted).toBe(false);
  });

  test.each([
    ['gemini-4-neon', ['low', 'medium', 'high', 'xhigh'], 'high'],
    ['gemini-4-carbon', ['low', 'medium', 'high'], 'medium'],
    ['gemini-4-argon', ['low', 'medium', 'high'], 'medium'],
    ['gemini-4-hydrogen', ['low', 'medium', 'high', 'xhigh'], 'high'],
    ['gemini-3.8-flash', ['low', 'medium', 'high'], 'medium'],
  ])('native Gemini %s uses reviewed exact-ID thinking and generateContent tool facts', (model, efforts, defaultEffort) => {
    expect(lookupModelRoutingMetadata(model, 'gemini')).toMatchObject({
      reasoningEfforts: efforts,
      reasoningMode: 'optional',
      defaultEffort,
      contextWindowTokens: 1_048_576,
    });
    const normalized = normalizeModel(model, undefined, 'gemini');
    const decision = getModelReasoning(normalized, 'gemini');
    expect(decision).toMatchObject({
      support: 'supported',
      mode: 'optional',
      default: defaultEffort,
      selectableEfforts: efforts,
    });
    expect(normalized.protocols).toEqual(['generate-content']);
    expect(getModelRoutingChoices(normalized, 'gemini', null, { requiresTools: true })).toEqual(
      efforts.map(effort => ({ effort, protocol: 'generate-content' })),
    );
    expect(assessReasoningEffort(decision, 'minimal', { automatic: true }).admitted).toBe(false);
    expect(assessReasoningEffort(decision, undefined, { automatic: true }).admitted).toBe(true);
    // OpenAI-compatible Gemini Chat Completions requests (e.g. reasoning_effort: "minimal")
    // must not be rejected by native generateContent thinkingLevel facts.
    expect(() => validateReasoningEffort(
      Buffer.from(JSON.stringify({ model, reasoning_effort: 'minimal', messages: [{ role: 'user', content: 'hi' }] })),
      'gemini',
      '/v1beta/openai/chat/completions',
      {},
    )).not.toThrow();
  });

  test.each([
    'gemini-4-neon-preview', 'gemini-4-carbon-cyber', 'gemini-3.8-flash-tts',
    'gemini-3.1-flash-image', 'gemini-2.5-pro', 'gemini-4-neon-2099-01-01',
  ])('unreviewed Gemini model %s does not inherit native Gemini thinking or protocol facts', model => {
    expect(lookupModelRoutingMetadata(model, 'gemini')).toBeNull();
    const normalized = normalizeModel(model, undefined, 'gemini');
    expect(normalized).not.toHaveProperty('protocols');
    expect(getModelRoutingChoices(normalized, 'gemini', null, { requiresTools: true })).toEqual([]);
    expect(resolveModelReasoning(model, 'gemini', { records: [] }).support).toBe('absent');
  });

  test('native Gemini facts do not leak to custom deployments or other providers', () => {
    for (const scope of [
      { provider: 'gemini', channel: 'native-api', deployment: 'https://custom.gemini.example' },
      { provider: 'gemini', channel: 'copilot-api' },
    ]) {
      const normalized = normalizeModel('gemini-4-neon', undefined, 'gemini', scope);
      expect(getModelReasoning(normalized, 'gemini').support).toBe('absent');
      expect(normalized).not.toHaveProperty('protocols');
      expect(normalized).not.toHaveProperty('contextWindow');
    }
    for (const provider of ['vertex', 'openai', 'copilot']) {
      const normalized = normalizeModel('gemini-4-neon', undefined, provider);
      expect(getModelReasoning(normalized, provider).support).toBe('absent');
      expect(getModelRoutingChoices(normalized, provider, null, { requiresTools: true })).toEqual([]);
    }
  });

  test('effort-only exact-ID mapping without contextWindowTokens enters tier fallback while classifier still requires context capacity', () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-effort-only-mapping-'));
    const previousPath = process.env.AWF_MODEL_API_MAPPING_PATH;
    try {
      const mappingFile = path.join(temp, 'model-api-mapping.json');
      fs.writeFileSync(mappingFile, JSON.stringify({
        lastUpdated: '2026-11-28T18:00:00Z',
        providers: {
          openai: {
            endpoints: { responses: { path: '/v1/responses' } },
            modelProtocols: {
              'gpt-6.9-effort-only': [{ protocol: 'responses', support: { state: 'supported' } }],
            },
            models: [{
              family: 'gpt-6.9-effort-only',
              patterns: ['gpt-6.9-effort-only*'],
              routingPatterns: ['gpt-6.9-effort-only'],
              endpoints: ['responses'],
              routing: { reasoningEfforts: ['low', 'medium', 'high'] },
            }],
          },
        },
      }));
      process.env.AWF_MODEL_API_MAPPING_PATH = mappingFile;
      jest.isolateModules(() => {
        const mappingMod = require('./model-api-mapping');
        const { normalizeModel: isoNormalize } = require('./routing-catalogue');
        const { buildRoutingCandidates: isoBuild } = require('./routing-candidates');
        const { orderFallbackChoices: isoFallback } = require('./routing-fallback-order');

        const routing = mappingMod.lookupModelRoutingMetadata('gpt-6.9-effort-only', 'openai');
        expect(routing).toEqual({
          family: 'gpt-6.9-effort-only',
          endpoints: ['responses'],
          reasoningEfforts: ['low', 'medium', 'high'],
        });
        expect(routing).not.toHaveProperty('contextWindowTokens');
        expect(mappingMod.lookupModelRoutingMetadata('gpt-6.9-effort-only-pro', 'openai')).toBeNull();

        const normalized = isoNormalize('gpt-6.9-effort-only', undefined, 'openai');
        expect(normalized).not.toHaveProperty('contextWindow');
        const pool = isoBuild({
          catalogue: { provider: 'openai', configured: true, discovery: 'complete', models: [normalized] },
        });
        const fallback = isoFallback(pool, { codingTiers: {} });
        expect(fallback).toHaveLength(1);
        expect(fallback[0]).toMatchObject({
          wireModel: 'gpt-6.9-effort-only',
          choice: { model: 'openai/gpt-6.9-effort-only', effort: 'medium' },
        });
        const selectedMapping = pool.byId[fallback[0].choice.id];
        expect(selectedMapping).not.toHaveProperty('contextWindow');
        expect(() => preflightClassifierRequest(selectedMapping, {
          system_prompt: 'classify',
          prompt: 'fix bug',
        })).toThrow(expect.objectContaining({
          code: 'routing_configuration_error',
          message: expect.stringContaining('authoritative context capacity'),
        }));
      });
    } finally {
      if (previousPath === undefined) delete process.env.AWF_MODEL_API_MAPPING_PATH;
      else process.env.AWF_MODEL_API_MAPPING_PATH = previousPath;
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
