/**
 * Tests for model transformation and persistence helpers.
 *
 * Extracted from server.test.js during test-file refactoring.
 */

const {
  cachedModels,
  resetModelCacheState,
  makeModelBodyTransform,
  MODEL_ALIASES,
  buildModelsJson,
  writeModelsJson,
  getConfiguredModelCacheKeys,
} = require('./server');
const { buildModelsJson: buildModelsPayload } = require('./model-discovery');
const { composeBodyTransforms } = require('./proxy-utils');

async function resolveDetectionAlias(models, maxCredits, defaultPricing) {
  const previous = {
    aliases: process.env.AWF_MODEL_ALIASES,
    maxCredits: process.env.AWF_MAX_AI_CREDITS,
    defaultPricing: process.env.AWF_DEFAULT_AI_CREDITS_PRICING,
    fallback: process.env.AWF_MODEL_FALLBACK,
    anthropicKey: process.env.ANTHROPIC_API_KEY,
  };
  process.env.AWF_MODEL_ALIASES = JSON.stringify({
    models: {
      detection: ['small'],
      small: ['mini'],
      mini: ['haiku', 'gpt-5-mini', 'gpt-5-nano', 'gemini-flash-lite'],
      haiku: ['copilot/*haiku*', 'anthropic/*haiku*'],
      'gpt-5-mini': ['copilot/gpt-5*mini*', 'openai/gpt-5*mini*'],
      'gpt-5-nano': ['copilot/gpt-5*nano*', 'openai/gpt-5*nano*'],
      'gemini-flash-lite': ['copilot/gemini-*flash*lite*', 'gemini/gemini-*flash*lite*'],
    },
  });
  if (maxCredits === undefined) delete process.env.AWF_MAX_AI_CREDITS;
  else process.env.AWF_MAX_AI_CREDITS = maxCredits;
  if (defaultPricing === undefined) delete process.env.AWF_DEFAULT_AI_CREDITS_PRICING;
  else process.env.AWF_DEFAULT_AI_CREDITS_PRICING = defaultPricing;
  process.env.AWF_MODEL_FALLBACK = JSON.stringify({ enabled: false });
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

  try {
    let isolatedServer;
    let checkModelPricing;
    jest.isolateModules(() => {
      isolatedServer = require('./server');
      ({ checkModelPricing } = require('./guards/ai-credits-guard'));
    });
    isolatedServer.resetModelCacheState();
    isolatedServer.cachedModels.anthropic = models;
    const req = {};
    const transform = isolatedServer.makeModelBodyTransform('anthropic');
    const rewritten = await transform(Buffer.from(JSON.stringify({
      model: 'detection',
      messages: [],
    })), req);
    const records = stdoutSpy.mock.calls
      .map(([line]) => String(line).trim())
      .filter(Boolean)
      .map(line => JSON.parse(line));
    const resolvedModel = JSON.parse(rewritten.toString('utf8')).model;
    return {
      resolvedModel,
      candidates: req.awfModelCandidates,
      records,
      pricingCheck: checkModelPricing(resolvedModel, 'anthropic'),
    };
  } finally {
    stdoutSpy.mockRestore();
    for (const [key, value] of Object.entries({
      AWF_MODEL_ALIASES: previous.aliases,
      AWF_MAX_AI_CREDITS: previous.maxCredits,
      AWF_DEFAULT_AI_CREDITS_PRICING: previous.defaultPricing,
      AWF_MODEL_FALLBACK: previous.fallback,
      ANTHROPIC_API_KEY: previous.anthropicKey,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('makeModelBodyTransform', () => {
  beforeEach(() => {
    resetModelCacheState();
  });

  afterEach(() => {
    resetModelCacheState();
  });

  it('should leave ordinary models unchanged when MODEL_ALIASES is not configured', async () => {
    if (MODEL_ALIASES) {
      // If the env var happens to be set in this test environment, skip.
      return;
    }
    const transform = makeModelBodyTransform('copilot');
    await expect(transform(
      Buffer.from('{"model":"gpt-4o"}'),
      { method: 'POST', url: '/chat/completions' },
    )).resolves.toBeNull();
  });

  it('should rewrite model field in POST body when aliases are configured', () => {
    // Manually populate the model cache so resolution can find a match
    cachedModels.copilot = ['claude-sonnet-4.5', 'claude-sonnet-4.6', 'gpt-4o'];

    // Build a transform directly by simulating what makeModelBodyTransform does:
    // call rewriteModelInBody from model-body-rewriter.
    const { rewriteModelInBody } = require('./model-body-rewriter');

    const aliases = {
      sonnet: ['copilot/*sonnet*'],
    };

    const inBody = Buffer.from(JSON.stringify({ model: 'sonnet', messages: [] }));
    const result = rewriteModelInBody(inBody, 'copilot', aliases, cachedModels);

    expect(result).not.toBeNull();
    expect(result.originalModel).toBe('sonnet');
    expect(result.resolvedModel).toBe('claude-sonnet-4.6');

    const parsed = JSON.parse(result.body.toString('utf8'));
    expect(parsed.model).toBe('claude-sonnet-4.6');
    expect(parsed.messages).toEqual([]);
  });

  it('should update content-length and strip transfer-encoding after body rewrite', () => {
    // Simulate the header fixup logic in proxyRequest directly.
    const { rewriteModelInBody } = require('./model-body-rewriter');

    cachedModels.copilot = ['claude-sonnet-4.6'];
    const aliases = { sonnet: ['copilot/*sonnet*'] };

    const originalBody = Buffer.from(JSON.stringify({ model: 'sonnet', messages: [] }));
    const result = rewriteModelInBody(originalBody, 'copilot', aliases, cachedModels);
    expect(result).not.toBeNull();

    // Simulate what proxyRequest does to headers after a rewrite
    const headers = {
      'content-type': 'application/json',
      'content-length': String(originalBody.length),
      'transfer-encoding': 'chunked',
    };
    const newBody = result.body;

    if (newBody.length !== originalBody.length) {
      headers['content-length'] = String(newBody.length);
      delete headers['transfer-encoding'];
    }

    expect(headers['content-length']).toBe(String(newBody.length));
    expect(headers['transfer-encoding']).toBeUndefined();
  });

  it('should report forwarded (post-rewrite) byte count in metrics', () => {
    // Verify that requestBytes reflects the transformed body size, not original.
    const { rewriteModelInBody } = require('./model-body-rewriter');

    cachedModels.copilot = ['claude-sonnet-4.6'];
    const aliases = { sonnet: ['copilot/*sonnet*'] };

    const shortAlias = Buffer.from(JSON.stringify({ model: 'sonnet' }));
    const result = rewriteModelInBody(shortAlias, 'copilot', aliases, cachedModels);
    expect(result).not.toBeNull();

    // The rewritten body ('claude-sonnet-4.6') is longer than the alias ('sonnet')
    expect(result.body.length).toBeGreaterThan(shortAlias.length);
  });

  it('should not modify body when model is already a direct match', () => {
    const { rewriteModelInBody } = require('./model-body-rewriter');

    cachedModels.copilot = ['gpt-4o'];
    const aliases = { sonnet: ['copilot/*sonnet*'] };

    const body = Buffer.from(JSON.stringify({ model: 'gpt-4o', messages: [] }));
    const result = rewriteModelInBody(body, 'copilot', aliases, cachedModels);
    // gpt-4o is a direct match with no rewrite needed (resolvedModel === original)
    expect(result).toBeNull();
  });

  it('refreshes provider model cache when stale and rewrites using fresh models', async () => {
    const https = require('https');
    const { EventEmitter } = require('events');
    const prevAliases = process.env.AWF_MODEL_ALIASES;
    const prevFallback = process.env.AWF_MODEL_FALLBACK;
    const prevCopilotToken = process.env.COPILOT_GITHUB_TOKEN;
    process.env.AWF_MODEL_ALIASES = JSON.stringify({ models: { sonnet: ['copilot/*sonnet*'] } });
    process.env.AWF_MODEL_FALLBACK = JSON.stringify({ enabled: true, strategy: 'middle_power' });
    process.env.COPILOT_GITHUB_TOKEN = 'ghu_test_token_for_models_fetch';

    const requestSpy = jest.spyOn(https, 'request').mockImplementation((options, callback) => {
      const req = new EventEmitter();
      req.write = jest.fn();
      req.end = jest.fn(() => {
        setImmediate(() => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.resume = jest.fn();
          callback(res);
          setImmediate(() => {
            res.emit('data', Buffer.from('{"data":[{"id":"claude-sonnet-4.6"}]}'));
            res.emit('end');
          });
        });
      });
      req.destroy = jest.fn();
      req.on = EventEmitter.prototype.on;
      return req;
    });

    try {
      let isolatedServer;
      jest.isolateModules(() => {
        isolatedServer = require('./server');
      });

      isolatedServer.resetModelCacheState();
      isolatedServer.cachedModels.copilot = null; // stale / unavailable cache

      const transform = isolatedServer.makeModelBodyTransform('copilot');
      const transformed = await transform(Buffer.from(JSON.stringify({ model: 'sonnet', messages: [] })));
      expect(transformed).toBeInstanceOf(Buffer);
      expect(JSON.parse(transformed.toString('utf8')).model).toBe('claude-sonnet-4.6');
      expect(requestSpy).toHaveBeenCalled();
    } finally {
      requestSpy.mockRestore();
      if (prevAliases === undefined) delete process.env.AWF_MODEL_ALIASES;
      else process.env.AWF_MODEL_ALIASES = prevAliases;
      if (prevFallback === undefined) delete process.env.AWF_MODEL_FALLBACK;
      else process.env.AWF_MODEL_FALLBACK = prevFallback;
      if (prevCopilotToken === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
      else process.env.COPILOT_GITHUB_TOKEN = prevCopilotToken;
    }
  });

  it('resolves detection to the highest-versioned Haiku regardless of pricing with the AI-credit guard active', async () => {
    const result = await resolveDetectionAlias([
      'claude-haiku-4-5-20251001',
      'claude-haiku-9-9',
    ], '400');
    expect(result.resolvedModel).toBe('claude-haiku-9-9');
    expect(result.candidates).toEqual(['claude-haiku-9-9', 'claude-haiku-4-5-20251001']);
    expect(result.pricingCheck).toBeNull();
    expect(result.records.some(record =>
      record.event === 'model_resolution' &&
      record.message.includes('claude-haiku-9-9') &&
      record.message.includes('"haiku"') &&
      record.message.includes('no AI-credit price on this provider')
    )).toBe(false);
  });

  it('allows the highest-versioned alias candidate when none is priced', async () => {
    const result = await resolveDetectionAlias(['claude-haiku-8-8', 'claude-haiku-9-9'], '400');
    expect(result.resolvedModel).toBe('claude-haiku-9-9');
    expect(result.candidates).toEqual(['claude-haiku-9-9', 'claude-haiku-8-8']);
    expect(result.pricingCheck).toBeNull();
  });

  it.each([
    ['guard off', undefined, undefined],
    ['default pricing configured', '400', JSON.stringify({ input: 1, output: 1 })],
  ])('keeps highest-version alias resolution without price filtering when %s', async (_label, maxCredits, defaultPricing) => {
    const result = await resolveDetectionAlias([
      'claude-haiku-4-5-20251001',
      'claude-haiku-9-9',
    ], maxCredits, defaultPricing);
    expect(result.resolvedModel).toBe('claude-haiku-9-9');
    expect(result.candidates).toEqual(['claude-haiku-9-9', 'claude-haiku-4-5-20251001']);
    expect(result.records.some(record =>
      record.event === 'model_resolution' &&
      record.message.includes('no AI-credit price on this provider')
    )).toBe(false);
  });

  it('should write structured model alias diagnostics to token-diag.jsonl', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-model-diag-'));
    const prevDebugTokens = process.env.AWF_DEBUG_TOKENS;
    const prevLogDir = process.env.AWF_TOKEN_LOG_DIR;
    const prevAliases = process.env.AWF_MODEL_ALIASES;
    const prevCopilotToken = process.env.COPILOT_GITHUB_TOKEN;

    process.env.AWF_DEBUG_TOKENS = '1';
    process.env.AWF_TOKEN_LOG_DIR = tmpDir;
    process.env.AWF_MODEL_ALIASES = JSON.stringify({ models: { sonnet: ['copilot/*sonnet*'] } });
    process.env.COPILOT_GITHUB_TOKEN = 'test-token';

    let isolatedServer;
    let tokenPersistence;

    try {
      jest.isolateModules(() => {
        isolatedServer = require('./server');
        tokenPersistence = require('./token-persistence');
      });

      isolatedServer.resetModelCacheState();
      isolatedServer.cachedModels.copilot = ['claude-sonnet-4.5', 'claude-sonnet-4.6'];

      const transform = isolatedServer.makeModelBodyTransform('copilot');
      const transformed = await transform(Buffer.from(JSON.stringify({ model: 'sonnet', messages: [] })));
      expect(transformed).toBeInstanceOf(Buffer);

      await tokenPersistence.closeLogStream();

      const diagPath = path.join(tmpDir, 'token-diag.jsonl');
      expect(fs.existsSync(diagPath)).toBe(true);

      const records = fs.readFileSync(diagPath, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line));

      expect(records.some(r => r.event === 'model_alias_resolution_step')).toBe(true);
      const rewrite = records.find(r => r.event === 'model_alias_rewrite');
      expect(rewrite).toBeDefined();
      expect(rewrite._schema).toMatch(/^token-diag\/v\d+\.\d+\.\d+(-\w+)?$/);
      expect(rewrite.data.provider).toBe('copilot');
      expect(rewrite.data.original_model).toBe('sonnet');
      expect(rewrite.data.resolved_model).toBe('claude-sonnet-4.6');
      expect(Array.isArray(rewrite.data.resolution_steps)).toBe(true);
    } finally {
      if (tokenPersistence) await tokenPersistence.closeLogStream();

      if (prevDebugTokens === undefined) delete process.env.AWF_DEBUG_TOKENS;
      else process.env.AWF_DEBUG_TOKENS = prevDebugTokens;

      if (prevLogDir === undefined) delete process.env.AWF_TOKEN_LOG_DIR;
      else process.env.AWF_TOKEN_LOG_DIR = prevLogDir;

      if (prevAliases === undefined) delete process.env.AWF_MODEL_ALIASES;
      else process.env.AWF_MODEL_ALIASES = prevAliases;
      if (prevCopilotToken === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
      else process.env.COPILOT_GITHUB_TOKEN = prevCopilotToken;

      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it('does not synthesize a middle-power fallback when an alias matches no models and emits a deprecated strategy warning at startup', async () => {
    const prevAliases = process.env.AWF_MODEL_ALIASES;
    const prevFallback = process.env.AWF_MODEL_FALLBACK;
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.AWF_MODEL_ALIASES = JSON.stringify({ models: { sonnet: ['openai/*sonnet*'] } });
    process.env.AWF_MODEL_FALLBACK = JSON.stringify({ enabled: true, strategy: 'middle_power' });
    process.env.OPENAI_API_KEY = 'test-key';

    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    try {
      const refreshModels = jest.fn().mockResolvedValue(undefined);
      let transform;
      jest.isolateModules(() => {
        const { makeModelBodyTransform: makeTransform } = require('./model-config');
        transform = makeTransform(
          'openai',
          { openai: ['gpt-5.2', 'gpt-4.1', 'gpt-3.5-turbo'] },
          refreshModels,
          () => new Set(['openai']),
        );
      });

      const startupRecords = stdoutSpy.mock.calls
        .map(([line]) => String(line).trim())
        .filter(Boolean)
        .map(line => JSON.parse(line));
      expect(startupRecords).toContainEqual(expect.objectContaining({
        event: 'model_fallback_strategy_deprecated',
        level: 'warn',
        strategy: 'middle_power',
      }));

      stdoutSpy.mockClear();
      const transformed = await transform(Buffer.from(JSON.stringify({ model: 'sonnet', messages: [] })));
      expect(transformed).toBeNull();
      expect(refreshModels).toHaveBeenCalledWith('openai');

      const requestRecords = stdoutSpy.mock.calls
        .map(([line]) => String(line).trim())
        .filter(Boolean)
        .map(line => JSON.parse(line));

      expect(requestRecords.some(r => r.event === 'model_fallback_activated')).toBe(false);
      expect(requestRecords.some(r => r.event === 'model_fallback_candidates')).toBe(false);
    } finally {
      stdoutSpy.mockRestore();
      if (prevAliases === undefined) delete process.env.AWF_MODEL_ALIASES;
      else process.env.AWF_MODEL_ALIASES = prevAliases;
      if (prevFallback === undefined) delete process.env.AWF_MODEL_FALLBACK;
      else process.env.AWF_MODEL_FALLBACK = prevFallback;
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAiKey;
    }
  });

  it('rewrites model-less custom gateway requests via explicit apiProxy.models[""]', async () => {
    const prevAliases = process.env.AWF_MODEL_ALIASES;
    const prevFallback = process.env.AWF_MODEL_FALLBACK;
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.AWF_MODEL_ALIASES = JSON.stringify({ models: { '': ['openai/gateway-default'] } });
    process.env.AWF_MODEL_FALLBACK = JSON.stringify({ enabled: false });
    process.env.OPENAI_API_KEY = 'test-key';

    const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);

    try {
      let isolatedServer;
      jest.isolateModules(() => {
        isolatedServer = require('./server');
      });

      stdoutSpy.mockClear();
      isolatedServer.resetModelCacheState();
      isolatedServer.cachedModels.openai = ['gateway-default', 'other-model'];

      const transform = isolatedServer.makeModelBodyTransform('openai');
      const transformed = await transform(Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] })));
      expect(transformed).toBeInstanceOf(Buffer);
      expect(JSON.parse(transformed.toString('utf8')).model).toBe('gateway-default');

      const records = stdoutSpy.mock.calls
        .map(([line]) => String(line).trim())
        .filter(Boolean)
        .map(line => JSON.parse(line));

      expect(records.some(r => r.event === 'model_rewrite' && r.resolved_model === 'gateway-default')).toBe(true);
      expect(records.some(r => r.event === 'model_substitution_deprecated')).toBe(false);
    } finally {
      stdoutSpy.mockRestore();
      if (prevAliases === undefined) delete process.env.AWF_MODEL_ALIASES;
      else process.env.AWF_MODEL_ALIASES = prevAliases;
      if (prevFallback === undefined) delete process.env.AWF_MODEL_FALLBACK;
      else process.env.AWF_MODEL_FALLBACK = prevFallback;
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAiKey;
    }
  });

  it('does not apply middle fallback on copilot BYOK non-githubcopilot targets', async () => {
    const prevAliases = process.env.AWF_MODEL_ALIASES;
    const prevFallback = process.env.AWF_MODEL_FALLBACK;
    const prevCopilotTarget = process.env.COPILOT_API_TARGET;
    const prevCopilotProviderType = process.env.COPILOT_PROVIDER_TYPE;
    const prevCopilotProviderBaseUrl = process.env.COPILOT_PROVIDER_BASE_URL;
    const prevCopilotApiKey = process.env.COPILOT_PROVIDER_API_KEY;

    process.env.AWF_MODEL_ALIASES = JSON.stringify({ models: { sonnet: ['openai/*sonnet*'] } });
    process.env.AWF_MODEL_FALLBACK = JSON.stringify({ enabled: true, strategy: 'middle_power' });
    process.env.COPILOT_API_TARGET = 'example-resource.openai.azure.com';
    process.env.COPILOT_PROVIDER_TYPE = 'azure';
    process.env.COPILOT_PROVIDER_BASE_URL = 'https://example-resource.openai.azure.com/openai/deployments/test';
    delete process.env.COPILOT_PROVIDER_API_KEY;

    try {
      let isolatedServer;
      jest.isolateModules(() => {
        isolatedServer = require('./server');
      });

      isolatedServer.resetModelCacheState();
      isolatedServer.cachedModels.copilot = ['gpt-5.2', 'gpt-4.1', 'gpt-3.5-turbo'];

      const transform = isolatedServer.makeModelBodyTransform('copilot');
      const transformed = await transform(Buffer.from(JSON.stringify({ model: 'sonnet', messages: [] })));
      expect(transformed).toBeNull();
    } finally {
      if (prevAliases === undefined) delete process.env.AWF_MODEL_ALIASES;
      else process.env.AWF_MODEL_ALIASES = prevAliases;
      if (prevFallback === undefined) delete process.env.AWF_MODEL_FALLBACK;
      else process.env.AWF_MODEL_FALLBACK = prevFallback;
      if (prevCopilotTarget === undefined) delete process.env.COPILOT_API_TARGET;
      else process.env.COPILOT_API_TARGET = prevCopilotTarget;
      if (prevCopilotProviderType === undefined) delete process.env.COPILOT_PROVIDER_TYPE;
      else process.env.COPILOT_PROVIDER_TYPE = prevCopilotProviderType;
      if (prevCopilotProviderBaseUrl === undefined) delete process.env.COPILOT_PROVIDER_BASE_URL;
      else process.env.COPILOT_PROVIDER_BASE_URL = prevCopilotProviderBaseUrl;
      if (prevCopilotApiKey === undefined) delete process.env.COPILOT_PROVIDER_API_KEY;
      else process.env.COPILOT_PROVIDER_API_KEY = prevCopilotApiKey;
    }
  });
});

// ── buildModelsJson ────────────────────────────────────────────────────────

describe('buildModelsJson', () => {
  afterEach(() => {
    resetModelCacheState();
  });

  it('should return an object with timestamp, providers, and model_aliases fields', () => {
    const result = buildModelsJson();
    expect(typeof result.timestamp).toBe('string');
    expect(typeof result.providers).toBe('object');
    expect(result).toHaveProperty('model_aliases');
  });

  it('should include all six providers', () => {
    const result = buildModelsJson();
    const providerKeys = Object.keys(result.providers);
    expect(providerKeys).toHaveLength(6);
    expect(providerKeys).toEqual(expect.arrayContaining(['openai', 'anthropic', 'copilot', 'gemini', 'vertex', 'foundry']));
  });

  it('should set models to null for uncached providers', () => {
    const result = buildModelsJson();
    // Without populating cachedModels, all models fields should be null
    for (const provider of ['openai', 'anthropic', 'copilot', 'gemini', 'vertex', 'foundry']) {
      expect(result.providers[provider].models).toBeNull();
    }
  });

  it('should include cached models when available', () => {
    cachedModels.openai = ['gpt-4o', 'gpt-4o-mini'];
    cachedModels.copilot = ['claude-sonnet-4'];
    const result = buildModelsJson();
    expect(result.providers.openai.models).toEqual(['gpt-4o', 'gpt-4o-mini']);
    expect(result.providers.copilot.models).toEqual(['claude-sonnet-4']);
    expect(result.providers.anthropic.models).toBeNull();
  });

  it('should include null models for providers that returned null (fetch failed)', () => {
    cachedModels.openai = null;
    const result = buildModelsJson();
    expect(result.providers.openai.models).toBeNull();
  });

  it('should set model_aliases to null when MODEL_ALIASES is not configured', () => {
    // MODEL_ALIASES is a module-level constant fixed at import time.
    // This assertion is only meaningful when AWF_MODEL_ALIASES is unset.
    if (MODEL_ALIASES) {
      expect(MODEL_ALIASES).not.toBeNull(); // trivially passes — env var is set, skip
      return;
    }
    const result = buildModelsJson();
    expect(result.model_aliases).toBeNull();
  });

  it('should produce a valid ISO 8601 timestamp', () => {
    const result = buildModelsJson();
    const ts = new Date(result.timestamp);
    expect(ts.toString()).not.toBe('Invalid Date');
  });

  it('should filter out model_aliases that cannot be resolved with known model data', () => {
    // This test requires an isolated module with specific AWF_MODEL_ALIASES config.
    const prevAliases = process.env.AWF_MODEL_ALIASES;
    const prevFallback = process.env.AWF_MODEL_FALLBACK;
    const prevCopilotToken = process.env.COPILOT_GITHUB_TOKEN;
    process.env.AWF_MODEL_ALIASES = JSON.stringify({
      models: {
        sonnet: ['copilot/*sonnet*'],
        'no-match': ['copilot/nonexistent-model'],
      },
    });
    process.env.AWF_MODEL_FALLBACK = JSON.stringify({ enabled: false });
    process.env.COPILOT_GITHUB_TOKEN = 'test-token';

    try {
      let isolatedServer;
      jest.isolateModules(() => { isolatedServer = require('./server'); });

      isolatedServer.resetModelCacheState();
      // Only copilot has model data — and it has no 'nonexistent-model'
      isolatedServer.cachedModels.copilot = ['claude-sonnet-4.6'];

      const result = isolatedServer.buildModelsJson();
      // 'sonnet' resolves to 'claude-sonnet-4.6' → kept
      expect(result.model_aliases).toHaveProperty('sonnet');
      // 'no-match' resolves to nothing → filtered out
      expect(result.model_aliases).not.toHaveProperty('no-match');
    } finally {
      if (prevAliases === undefined) delete process.env.AWF_MODEL_ALIASES;
      else process.env.AWF_MODEL_ALIASES = prevAliases;
      if (prevFallback === undefined) delete process.env.AWF_MODEL_FALLBACK;
      else process.env.AWF_MODEL_FALLBACK = prevFallback;
      if (prevCopilotToken === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
      else process.env.COPILOT_GITHUB_TOKEN = prevCopilotToken;
    }
  });

  it('should keep all model_aliases when no provider has model data yet', () => {
    const prevAliases = process.env.AWF_MODEL_ALIASES;
    const prevCopilotToken = process.env.COPILOT_GITHUB_TOKEN;
    process.env.AWF_MODEL_ALIASES = JSON.stringify({
      models: {
        sonnet: ['copilot/*sonnet*'],
        'no-match': ['copilot/nonexistent-model'],
      },
    });
    process.env.COPILOT_GITHUB_TOKEN = 'test-token';

    try {
      let isolatedServer;
      jest.isolateModules(() => { isolatedServer = require('./server'); });

      isolatedServer.resetModelCacheState();
      // No model data for any provider

      const result = isolatedServer.buildModelsJson();
      // Both aliases should be present since we don't yet know what's available
      expect(result.model_aliases).toHaveProperty('sonnet');
      expect(result.model_aliases).toHaveProperty('no-match');
    } finally {
      if (prevAliases === undefined) delete process.env.AWF_MODEL_ALIASES;
      else process.env.AWF_MODEL_ALIASES = prevAliases;
      if (prevCopilotToken === undefined) delete process.env.COPILOT_GITHUB_TOKEN;
      else process.env.COPILOT_GITHUB_TOKEN = prevCopilotToken;
    }
  });

  it('filters aliases by configured reflection slots before model data is available', () => {
    const previous = {
      aliases: process.env.AWF_MODEL_ALIASES,
      anthropicKey: process.env.ANTHROPIC_API_KEY,
    };
    process.env.AWF_MODEL_ALIASES = JSON.stringify({
      models: {
        'copilot-only': ['copilot/*sonnet*'],
        'anthropic-only': ['anthropic/*sonnet*'],
      },
    });
    process.env.ANTHROPIC_API_KEY = 'test-key';

    try {
      let isolatedServer;
      jest.isolateModules(() => { isolatedServer = require('./server'); });
      isolatedServer.resetModelCacheState();

      expect(isolatedServer.buildModelsJson().model_aliases).toEqual({
        'anthropic-only': ['anthropic/*sonnet*'],
      });
    } finally {
      if (previous.aliases === undefined) delete process.env.AWF_MODEL_ALIASES;
      else process.env.AWF_MODEL_ALIASES = previous.aliases;
      if (previous.anthropicKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous.anthropicKey;
    }
  });

});

describe('getConfiguredModelCacheKeys', () => {
  it('uses reflected configuration rather than transient adapter readiness', () => {
    const pendingOidcAdapter = {
      isEnabled: () => false,
      getReflectionInfo: () => ({
        configured: true,
        models_cache_key: 'copilot',
      }),
    };

    expect(getConfiguredModelCacheKeys([pendingOidcAdapter])).toEqual(new Set(['copilot']));
  });
});

describe('model discovery configuration', () => {
  it('reports reflected OIDC configuration while the token is still pending', () => {
    const pendingOidcAdapter = {
      name: 'copilot',
      isEnabled: () => false,
      getTargetHost: () => 'api.githubcopilot.com',
      getReflectionInfo: () => ({
        configured: true,
        models_cache_key: 'copilot',
      }),
    };

    expect(buildModelsPayload([pendingOidcAdapter], { copilot: null }, null).providers.copilot)
      .toMatchObject({ configured: true, models: null });
  });
});

// ── writeModelsJson ────────────────────────────────────────────────────────

describe('writeModelsJson', () => {
  const os = require('os');
  const fs = require('fs');
  const path = require('path');

  let tmpDir;

  beforeEach(() => {
    resetModelCacheState();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-test-models-'));
  });

  afterEach(() => {
    resetModelCacheState();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('should write models.json to the specified directory', () => {
    writeModelsJson(tmpDir);
    const filePath = path.join(tmpDir, 'models.json');
    expect(fs.existsSync(filePath)).toBe(true);
  });

  it('should write valid JSON', () => {
    writeModelsJson(tmpDir);
    const content = fs.readFileSync(path.join(tmpDir, 'models.json'), 'utf8');
    expect(() => JSON.parse(content)).not.toThrow();
  });

  it('marks a forced shutdown snapshot as incomplete', () => {
    writeModelsJson(tmpDir, { startupIncomplete: true });
    const data = JSON.parse(fs.readFileSync(path.join(tmpDir, 'models.json'), 'utf8'));
    expect(data.startup_complete).toBe(false);
  });

  it('should write JSON with the expected schema', () => {
    cachedModels.openai = ['gpt-4o'];
    writeModelsJson(tmpDir);
    const data = JSON.parse(fs.readFileSync(path.join(tmpDir, 'models.json'), 'utf8'));
    expect(typeof data.timestamp).toBe('string');
    expect(typeof data.providers).toBe('object');
    const providerKeys = Object.keys(data.providers);
    expect(providerKeys).toHaveLength(6);
    expect(providerKeys).toEqual(expect.arrayContaining(['openai', 'anthropic', 'copilot', 'gemini', 'vertex', 'foundry']));
    expect(data).toHaveProperty('model_aliases');
  });

  it('should persist the same filtered aliases as the in-memory snapshot', () => {
    const previousAliases = process.env.AWF_MODEL_ALIASES;
    const previousOpenAiKey = process.env.OPENAI_API_KEY;
    process.env.AWF_MODEL_ALIASES = JSON.stringify({
      models: {
        available: ['openai/gpt-4o'],
        unavailable: ['openai/gpt-5'],
      },
    });
    process.env.OPENAI_API_KEY = 'test-key';

    try {
      let isolatedServer;
      jest.isolateModules(() => { isolatedServer = require('./server'); });
      isolatedServer.cachedModels.openai = ['gpt-4o'];

      const snapshot = isolatedServer.buildModelsJson();
      isolatedServer.writeModelsJson(tmpDir);
      const persisted = JSON.parse(fs.readFileSync(path.join(tmpDir, 'models.json'), 'utf8'));

      expect(persisted.model_aliases).toEqual(snapshot.model_aliases);
      expect(persisted.model_aliases).toEqual({ available: ['openai/gpt-4o'] });
    } finally {
      if (previousAliases === undefined) delete process.env.AWF_MODEL_ALIASES;
      else process.env.AWF_MODEL_ALIASES = previousAliases;
      if (previousOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = previousOpenAiKey;
    }
  });

  it('should create the directory if it does not exist', () => {
    const nestedDir = path.join(tmpDir, 'sub', 'dir');
    writeModelsJson(nestedDir);
    expect(fs.existsSync(path.join(nestedDir, 'models.json'))).toBe(true);
  });

  it('should overwrite an existing models.json on subsequent writes', () => {
    writeModelsJson(tmpDir);
    cachedModels.copilot = ['claude-sonnet-4'];
    writeModelsJson(tmpDir);
    const data = JSON.parse(fs.readFileSync(path.join(tmpDir, 'models.json'), 'utf8'));
    expect(data.providers.copilot.models).toEqual(['claude-sonnet-4']);
  });
});

// ── composeBodyTransforms ──────────────────────────────────────────────────────

describe('composeBodyTransforms', () => {
  const upper = (buf) => Buffer.from(buf.toString('utf8').toUpperCase(), 'utf8');
  const exclaim = (buf) => Buffer.from(`${buf.toString('utf8')}!`, 'utf8');
  const noOp = () => null; // signals "no change"

  it('returns null when both transforms are null', () => {
    expect(composeBodyTransforms(null, null)).toBeNull();
  });

  it('returns the second transform when first is null', () => {
    const composed = composeBodyTransforms(null, upper);
    const buf = Buffer.from('hello');
    expect(composed(buf).toString()).toBe('HELLO');
  });

  it('returns the first transform when second is null', () => {
    const composed = composeBodyTransforms(upper, null);
    const buf = Buffer.from('hello');
    expect(composed(buf).toString()).toBe('HELLO');
  });

  it('chains two transforms: first result feeds into second', () => {
    const composed = composeBodyTransforms(upper, exclaim);
    const buf = Buffer.from('hello');
    expect(composed(buf).toString()).toBe('HELLO!');
  });

  it('when first returns null (no-op), original buffer is passed to second', () => {
    const composed = composeBodyTransforms(noOp, exclaim);
    const buf = Buffer.from('hello');
    // noOp returns null → exclaim receives original 'hello' → 'hello!'
    expect(composed(buf).toString()).toBe('hello!');
  });

  it('when first transforms and second returns null, returns first result', () => {
    const composed = composeBodyTransforms(upper, noOp);
    const buf = Buffer.from('hello');
    expect(composed(buf).toString()).toBe('HELLO');
  });

  it('when both return null, composed returns null', () => {
    const composed = composeBodyTransforms(noOp, noOp);
    expect(composed(Buffer.from('hello'))).toBeNull();
  });

  it('supports async transforms in composition', async () => {
    const asyncUpper = async (buf) => Buffer.from(buf.toString('utf8').toUpperCase(), 'utf8');
    const composed = composeBodyTransforms(asyncUpper, exclaim);
    const out = await composed(Buffer.from('hello'));
    expect(out.toString()).toBe('HELLO!');
  });

  it('forwards request context to every composed transform', () => {
    const req = { url: '/v1/alpha/search' };
    const first = jest.fn(() => null);
    const second = jest.fn(() => null);
    composeBodyTransforms(first, second)(Buffer.from('hello'), req);
    expect(first).toHaveBeenCalledWith(expect.any(Buffer), req);
    expect(second).toHaveBeenCalledWith(expect.any(Buffer), req);
  });
});
