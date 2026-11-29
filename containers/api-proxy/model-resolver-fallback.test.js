/**
 * Tests for rewriteModelInBody() and retired legacy resolver fallback removal
 * in model-resolver.js / model-body-rewriter.js / model-config.js.
 *
 * Tests for parseModelAliases, filterResolvableAliases,
 * filterAvailableModelsToConfiguredProviders, and cross-provider alias
 * fan-out live in model-resolver.test.js. resolveModel coverage lives in
 * model-resolver-resolution.test.js.
 */

const modelResolver = require('./model-resolver');
const modelDiscovery = require('./model-discovery');
const { resolveModel } = modelResolver;
const { rewriteModelInBody } = require('./model-body-rewriter');

describe('retired legacy resolver fallbacks', () => {
  it('removes selectMiddlePowerFallback and capability-tier sorting exports', () => {
    expect(modelResolver.selectMiddlePowerFallback).toBeUndefined();
    expect(modelDiscovery.getModelCapabilityTier).toBeUndefined();
    expect(modelDiscovery.getTierSortedModels).toBeUndefined();
  });

  it('does not rewrite unavailable gpt-5.<minor> via a gpt-5 alias or highest gpt-5.x fallback', () => {
    const aliases = { 'gpt-5': ['openai/gpt-5*'] };
    const models = { openai: ['gpt-5.2', 'gpt-5.4', 'gpt-4.1'] };

    expect(resolveModel('gpt-5.99', aliases, models, 'openai')).toBeNull();
    expect(resolveModel('gpt-5.99', {}, models, 'openai')).toBeNull();
    expect(rewriteModelInBody(
      Buffer.from(JSON.stringify({ model: 'gpt-5.99', messages: [] })),
      'openai',
      aliases,
      models,
    )).toBeNull();

    // Explicit gpt-5 alias still resolves through its configured patterns.
    const explicitAlias = resolveModel('gpt-5', aliases, models, 'openai');
    expect(explicitAlias).not.toBeNull();
    expect(explicitAlias.resolvedModel).toBe('gpt-5.4');
  });

  it('does not synthesize a middle-power fallback for unknown or model-less requests without apiProxy.models[""]', () => {
    const models = { openai: ['gpt-5.4', 'gpt-4.1', 'gpt-3.5-turbo'] };
    expect(resolveModel('unknown-model', {}, models, 'openai')).toBeNull();
    expect(rewriteModelInBody(
      Buffer.from(JSON.stringify({ messages: [] })),
      'openai',
      {},
      models,
    )).toBeNull();
  });

  it('accepts legacy apiProxy.modelFallback.strategy as a deprecated no-op with a startup warning', () => {
    const originalEnv = { ...process.env };
    const logged = [];
    jest.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      try { logged.push(JSON.parse(String(chunk))); } catch { /* ignore */ }
      return true;
    });

    try {
      process.env.AWF_MODEL_FALLBACK = JSON.stringify({
        enabled: true,
        strategy: 'middle_power',
        excludeEngines: ['openai'],
      });
      let modelConfig;
      jest.isolateModules(() => {
        modelConfig = require('./model-config');
      });

      expect(modelConfig.MODEL_FALLBACK).toEqual({
        enabled: true,
        excludeEngines: ['openai'],
      });
      expect(logged).toContainEqual(expect.objectContaining({
        level: 'warn',
        event: 'model_fallback_strategy_deprecated',
        strategy: 'middle_power',
      }));
    } finally {
      process.env = { ...originalEnv };
      jest.restoreAllMocks();
    }
  });
});

// ── rewriteModelInBody ─────────────────────────────────────────────────────

describe('rewriteModelInBody', () => {
  const availableModels = {
    copilot: ['claude-sonnet-4.5', 'claude-sonnet-4.6', 'gpt-4o'],
  };

  const aliases = {
    sonnet: ['copilot/*sonnet*'],
  };

  it('should rewrite an aliased model in the request body', () => {
    const body = Buffer.from(JSON.stringify({ model: 'sonnet', messages: [] }));
    const result = rewriteModelInBody(body, 'copilot', aliases, availableModels);
    expect(result).not.toBeNull();
    expect(result.resolvedModel).toBe('claude-sonnet-4.6');
    expect(result.originalModel).toBe('sonnet');
    const parsed = JSON.parse(result.body.toString('utf8'));
    expect(parsed.model).toBe('claude-sonnet-4.6');
  });

  it('should rewrite model aliases while preserving URL-style parameters for the provider', () => {
    const body = Buffer.from(JSON.stringify({ model: 'sonnet?effort=high', messages: [] }));
    const result = rewriteModelInBody(
      body,
      'copilot',
      aliases,
      { copilot: ['claude-sonnet-5', ...availableModels.copilot] }
    );

    expect(result).not.toBeNull();
    expect(result.originalModel).toBe('sonnet?effort=high');
    expect(result.resolvedModel).toBe('claude-sonnet-5?effort=high');
    const parsed = JSON.parse(result.body.toString('utf8'));
    expect(parsed.model).toBe('claude-sonnet-5?effort=high');
  });

  it('should return null for a model with no alias', () => {
    const body = Buffer.from(JSON.stringify({ model: 'gpt-4o', messages: [] }));
    // gpt-4o is a direct match, but the resolved model equals the original so we return null
    const result = rewriteModelInBody(body, 'copilot', aliases, availableModels);
    expect(result).toBeNull(); // No rewrite needed
  });

  it('should not rewrite the Copilot auto model', () => {
    const body = Buffer.from(JSON.stringify({ model: 'auto', messages: [] }));
    const result = rewriteModelInBody(body, 'copilot', aliases, availableModels);
    expect(result).toBeNull();
  });

  it('should return null for non-JSON body', () => {
    const body = Buffer.from('not json');
    const result = rewriteModelInBody(body, 'copilot', aliases, availableModels);
    expect(result).toBeNull();
  });

  it('should return null for an empty body', () => {
    const result = rewriteModelInBody(Buffer.alloc(0), 'copilot', aliases, availableModels);
    expect(result).toBeNull();
  });

  it('should return null when an unknown model cannot be resolved instead of synthesizing a fallback', () => {
    const body = Buffer.from(JSON.stringify({ model: 'unknown-alias', messages: [] }));
    const result = rewriteModelInBody(body, 'copilot', aliases, availableModels);
    expect(result).toBeNull();
  });

  it('should leave an unavailable gpt-5.<minor> model untouched in the resolver', () => {
    const body = Buffer.from(JSON.stringify({ model: 'gpt-5.5', messages: [] }));
    const result = rewriteModelInBody(
      body,
      'copilot',
      aliases,
      { copilot: ['gpt-5.2', 'gpt-5.4', 'gpt-4.1'] }
    );
    expect(result).toBeNull();
  });

  it('should try the default alias when model field is absent', () => {
    const defaultAliases = {
      '': ['copilot/*sonnet*'],
    };
    const body = Buffer.from(JSON.stringify({ messages: [] }));
    const result = rewriteModelInBody(body, 'copilot', defaultAliases, availableModels);
    expect(result).not.toBeNull();
    expect(result.resolvedModel).toBe('claude-sonnet-4.6');
    expect(result.originalModel).toBe('');
    const parsed = JSON.parse(result.body.toString('utf8'));
    expect(parsed.model).toBe('claude-sonnet-4.6');
  });

  it('should include a resolution log', () => {
    const body = Buffer.from(JSON.stringify({ model: 'sonnet', messages: [] }));
    const result = rewriteModelInBody(body, 'copilot', aliases, availableModels);
    expect(result).not.toBeNull();
    expect(Array.isArray(result.log)).toBe(true);
    expect(result.log.length).toBeGreaterThan(0);
  });

  it('should preserve other fields in the request body', () => {
    const original = { model: 'sonnet', messages: [{ role: 'user', content: 'hi' }], temperature: 0.7 };
    const body = Buffer.from(JSON.stringify(original));
    const result = rewriteModelInBody(body, 'copilot', aliases, availableModels);
    expect(result).not.toBeNull();
    const parsed = JSON.parse(result.body.toString('utf8'));
    expect(parsed.messages).toEqual(original.messages);
    expect(parsed.temperature).toBe(0.7);
  });
});

describe('runtime recovery does not emit legacy substitution deprecation logs', () => {
  it('recovers via coding-tier model-recovery.js without emitting model_substitution_deprecated', () => {
    const { recoverRequestModel } = require('./model-recovery');
    const logRequest = jest.fn();
    const req = {
      method: 'POST',
      url: '/chat/completions',
      awfModelCatalogAuthoritative: true,
      awfRuntimePricing: {
        copilot: [
          {
            id: 'gpt-5.4',
            supportedEndpoints: ['/chat/completions'],
            capabilities: { type: 'chat', supports: { tool_calls: true } },
          },
        ],
      },
    };
    const recovered = recoverRequestModel(
      Buffer.from(JSON.stringify({ model: 'gpt-5.99', messages: [{ role: 'user', content: 'hi' }] })),
      'copilot',
      req,
      'req-retained-recovery',
      logRequest,
    );
    expect(JSON.parse(recovered.toString('utf8')).model).toBe('gpt-5.4');
    expect(logRequest).toHaveBeenCalledWith(
      'warn',
      'model_fallback',
      expect.objectContaining({
        from_model: 'gpt-5.99',
        to_model: 'gpt-5.4',
      }),
    );
    expect(logRequest).not.toHaveBeenCalledWith(
      'warn',
      'model_substitution_deprecated',
      expect.anything(),
    );
  });
});
