/**
 * Tests for selectMiddlePowerFallback() and rewriteModelInBody() in
 * model-resolver.js / model-body-rewriter.js.
 *
 * Consolidates the selectMiddlePowerFallback coverage that was previously
 * split between two non-adjacent describe blocks in model-resolver.test.js:
 *   - basic fallback selection
 *   - price filtering
 *
 * Tests for parseModelAliases, filterResolvableAliases,
 * filterAvailableModelsToConfiguredProviders, and cross-provider alias
 * fan-out live in model-resolver.test.js. resolveModel coverage lives in
 * model-resolver-resolution.test.js.
 */

const { selectMiddlePowerFallback, resolveModel } = require('./model-resolver');
const { rewriteModelInBody } = require('./model-body-rewriter');

describe('automatic fallback provenance', () => {
  const models = { copilot: ['gpt-5.4', 'gpt-4.1'] };
  const enabled = { enabled: true, strategy: 'middle_power' };

  it('propagates a selected nested family replacement without changing ranking', () => {
    const result = resolveModel('outer', { outer: ['gpt-5.9', 'copilot/gpt-4.1'] }, models, 'copilot', [], enabled);
    expect(result).toMatchObject({
      resolvedModel: 'gpt-5.4', candidates: ['gpt-5.4', 'gpt-4.1'], automaticReplacement: true,
    });
    const rewritten = rewriteModelInBody(Buffer.from('{"model":"outer","messages":[]}'),
      'copilot', { outer: ['gpt-5.9', 'copilot/gpt-4.1'] }, models, enabled);
    expect(rewritten).toMatchObject({ originalModel: 'outer', automaticReplacement: true });
  });

  it('does not mark a genuine sibling authorizing the same selected model', () => {
    const result = resolveModel('outer', { outer: ['gpt-5.9', 'copilot/gpt-5.4'] }, models, 'copilot', [], enabled);
    expect(result.resolvedModel).toBe('gpt-5.4');
    expect(result.automaticReplacement).toBeUndefined();
    expect(result.fallback.activated).toBe(false);
  });

  it('does not mark ordinary aliases or native direct matches', () => {
    const direct = resolveModel('gpt-5.4', {}, models, 'copilot', [], enabled);
    const alias = resolveModel('outer', { outer: ['copilot/gpt-5.4'] }, models, 'copilot', [], enabled);
    expect(direct.automaticReplacement).toBeUndefined();
    expect(alias.automaticReplacement).toBeUndefined();
  });
});

describe('selectMiddlePowerFallback', () => {
  it('sorts Anthropic tiers as opus > sonnet > haiku and picks median', () => {
    const result = selectMiddlePowerFallback(
      'unknown',
      { anthropic: ['claude-haiku-4-5', 'claude-opus-4-1', 'claude-sonnet-4-5'] },
      'anthropic',
      'no_alias_match_and_not_in_available_models',
      { enabled: true, strategy: 'middle_power' }
    );
    expect(result.fallback.candidates.map(c => c.model)).toEqual([
      'claude-opus-4-1',
      'claude-sonnet-4-5',
      'claude-haiku-4-5',
    ]);
    expect(result.resolvedModel).toBe('claude-sonnet-4-5');
  });

  it('sorts OpenAI/Copilot tiers as gpt-5 > gpt-4 > gpt-3.5 and picks median', () => {
    const result = selectMiddlePowerFallback(
      'unknown',
      { openai: ['gpt-3.5-turbo', 'gpt-5.2', 'gpt-4.1'] },
      'openai',
      'no_alias_match_and_not_in_available_models',
      { enabled: true, strategy: 'middle_power' }
    );
    expect(result.fallback.candidates.map(c => c.model)).toEqual([
      'gpt-5.2',
      'gpt-4.1',
      'gpt-3.5-turbo',
    ]);
    expect(result.resolvedModel).toBe('gpt-4.1');
  });

  it('uses lexicographic sorting for unknown providers and picks median', () => {
    const result = selectMiddlePowerFallback(
      'unknown',
      { gemini: ['z-model', 'a-model', 'm-model'] },
      'gemini',
      'no_alias_match_and_not_in_available_models',
      { enabled: true, strategy: 'middle_power' }
    );
    expect(result.fallback.candidates.map(c => c.model)).toEqual(['a-model', 'm-model', 'z-model']);
    expect(result.resolvedModel).toBe('m-model');
  });

  it('returns null when no models are available for provider', () => {
    const result = selectMiddlePowerFallback(
      'unknown',
      { copilot: [] },
      'copilot',
      'no_alias_match_and_not_in_available_models',
      { enabled: true, strategy: 'middle_power' }
    );
    expect(result).toBeNull();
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

  it('should rewrite to middle-power fallback when alias cannot be resolved', () => {
    const body = Buffer.from(JSON.stringify({ model: 'unknown-alias', messages: [] }));
    const result = rewriteModelInBody(body, 'copilot', aliases, availableModels);
    expect(result).not.toBeNull();
    expect(result.fallback.activated).toBe(true);
  });

  it('should rewrite to highest available gpt-5 model when requested minor is unavailable', () => {
    const body = Buffer.from(JSON.stringify({ model: 'gpt-5.5', messages: [] }));
    const result = rewriteModelInBody(
      body,
      'copilot',
      aliases,
      { copilot: ['gpt-5.2', 'gpt-5.4', 'gpt-4.1'] }
    );
    expect(result).not.toBeNull();
    expect(result.originalModel).toBe('gpt-5.5');
    expect(result.resolvedModel).toBe('gpt-5.4');
    const parsed = JSON.parse(result.body.toString('utf8'));
    expect(parsed.model).toBe('gpt-5.4');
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

describe('selectMiddlePowerFallback pricing independence', () => {
  const catalog = [
    'crest-alpha-0416-block-a',
    'crest-alpha-0418-block-b',
    'crest-alpha-0420-block-c',
    'crest-alpha-0422-block-d',
    'gpt-4-turbo',
  ];
  it('keeps models without pricing in the fallback pool', () => {
    const result = selectMiddlePowerFallback(
      'something', { openai: catalog }, 'openai', 'test',
      { enabled: true, strategy: 'middle_power' }
    );
    expect(result.resolvedModel).toMatch(/^crest-alpha/);
    expect(result.fallback.used_price_filter).toBe(false);
    expect(result.fallback.candidates.map(candidate => candidate.model).sort()).toEqual([...catalog].sort());
  });

  it('selects a fallback when no available models have pricing', () => {
    const result = selectMiddlePowerFallback(
      'something', { openai: catalog.slice(0, -1) }, 'openai', 'test',
      { enabled: true, strategy: 'middle_power' }
    );
    expect(result.resolvedModel).toMatch(/^crest-alpha/);
    expect(result.fallback.candidates).toHaveLength(4);
    expect(result.fallback.used_price_filter).toBe(false);
  });

  it('ignores a legacy priceability predicate', () => {
    const predicate = jest.fn(() => false);
    const withPredicate = selectMiddlePowerFallback(
      'something', { openai: catalog }, 'openai', 'test',
      { enabled: true, strategy: 'middle_power', isModelPriceable: predicate }
    );
    const withoutPredicate = selectMiddlePowerFallback(
      'something', { openai: catalog }, 'openai', 'test',
      { enabled: true, strategy: 'middle_power' }
    );
    expect(withPredicate).toEqual(withoutPredicate);
    expect(predicate).not.toHaveBeenCalled();
  });
});

describe('legacy implicit substitution deprecation warnings', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('marks middle_power, gpt-5.<minor> family alias, and gpt-5.<minor> version fallback as deprecated and guides model-less callers to apiProxy.models[""]', () => {
    const modelLess = rewriteModelInBody(
      Buffer.from(JSON.stringify({ messages: [] })),
      'openai',
      {},
      { openai: ['gpt-5.4', 'gpt-4.1'] },
      { enabled: true, strategy: 'middle_power' },
    );
    expect(modelLess.deprecatedSubstitution).toBe('middle_power');
    expect(modelLess.log.some(line => line.includes('deprecated') && line.includes('apiProxy.models[""]'))).toBe(true);

    const familyAlias = rewriteModelInBody(
      Buffer.from(JSON.stringify({ model: 'gpt-5.99', messages: [] })),
      'openai',
      { 'gpt-5': ['openai/gpt-5*'] },
      { openai: ['gpt-5.4'] },
      { enabled: false, strategy: 'middle_power' },
    );
    expect(familyAlias.resolvedModel).toBe('gpt-5.4');
    expect(familyAlias.deprecatedSubstitution).toBe('gpt5_minor_family_alias');
    expect(familyAlias.log.some(line => line.includes('deprecated'))).toBe(true);

    const versionFallback = rewriteModelInBody(
      Buffer.from(JSON.stringify({ model: 'gpt-5.99', messages: [] })),
      'openai',
      {},
      { openai: ['gpt-5.4', 'gpt-4.1'] },
      { enabled: false, strategy: 'middle_power' },
    );
    expect(versionFallback.resolvedModel).toBe('gpt-5.4');
    expect(versionFallback.deprecatedSubstitution).toBe('gpt5_minor_version_fallback');
    expect(versionFallback.log.some(line => line.includes('deprecated'))).toBe(true);
  });

  it('emits structured model_substitution_deprecated warnings via makeModelBodyTransform for legacy substitution', async () => {
    const logged = [];
    jest.spyOn(process.stdout, 'write').mockImplementation(chunk => {
      try { logged.push(JSON.parse(String(chunk))); } catch { /* ignore */ }
      return true;
    });
    process.env.AWF_MODEL_ALIASES = JSON.stringify({
      models: {
        'gpt-5': ['openai/gpt-5*'],
        preferred: ['gpt-5.8'],
      },
    });
    let makeModelBodyTransform;
    jest.isolateModules(() => {
      ({ makeModelBodyTransform } = require('./model-config'));
    });

    const transform = makeModelBodyTransform(
      'openai',
      { openai: ['gpt-5.4', 'gpt-4.1'] },
      jest.fn(),
      () => new Set(['openai']),
      () => [{ id: 'gpt-5.4' }, { id: 'gpt-4.1' }],
    );

    await transform(Buffer.from(JSON.stringify({ messages: [] })), { method: 'POST', url: '/chat/completions' });
    await transform(Buffer.from(JSON.stringify({ model: 'gpt-5.99', messages: [] })), { method: 'POST', url: '/chat/completions' });
    await transform(Buffer.from(JSON.stringify({ model: 'preferred', messages: [] })), { method: 'POST', url: '/chat/completions' });

    const deprecationEvents = logged.filter(entry => entry.event === 'model_substitution_deprecated' && entry.level === 'warn');
    expect(deprecationEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        mechanism: 'middle_power',
        message: expect.stringContaining('apiProxy.models[""]'),
      }),
      expect.objectContaining({
        mechanism: 'gpt5_minor_family_alias',
        original_model: 'gpt-5.99',
      }),
      expect.objectContaining({
        mechanism: 'gpt5_minor_family_alias',
        original_model: 'preferred',
      }),
    ]));
  });

  it('does not emit model_substitution_deprecated when automatic model-recovery.js activates', () => {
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
      Buffer.from(JSON.stringify({ model: 'gpt-missing', messages: [{ role: 'user', content: 'hi' }] })),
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
        from_model: 'gpt-missing',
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
