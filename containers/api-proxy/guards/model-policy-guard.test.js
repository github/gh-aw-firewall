'use strict';

// Reset module registry between tests so env-var-based constants are re-evaluated.
beforeEach(() => {
  jest.resetModules();
  delete process.env.AWF_ALLOWED_MODELS;
  delete process.env.AWF_DISALLOWED_MODELS;
});

afterEach(() => {
  delete process.env.AWF_ALLOWED_MODELS;
  delete process.env.AWF_DISALLOWED_MODELS;
});

// Helper: load a fresh instance of the guard with the current env vars.
function loadGuard() {
  return require('./model-policy-guard');
}

describe('parseModelPatterns', () => {
  it('should return null for an empty string', () => {
    const { parseModelPatterns } = loadGuard();
    expect(parseModelPatterns('')).toBeNull();
    expect(parseModelPatterns('  ')).toBeNull();
    expect(parseModelPatterns(null)).toBeNull();
    expect(parseModelPatterns(undefined)).toBeNull();
  });

  it('should return null for invalid JSON', () => {
    const { parseModelPatterns } = loadGuard();
    expect(parseModelPatterns('not-json')).toBeNull();
    expect(parseModelPatterns('{}')).toBeNull();
    expect(parseModelPatterns('"string"')).toBeNull();
  });

  it('should return null for an empty array', () => {
    const { parseModelPatterns } = loadGuard();
    expect(parseModelPatterns('[]')).toBeNull();
  });

  it('should return null for arrays with non-string or empty items', () => {
    const { parseModelPatterns } = loadGuard();
    expect(parseModelPatterns('[1, 2]')).toBeNull();
    expect(parseModelPatterns('["gpt-*", 42]')).toBeNull();
    expect(parseModelPatterns('["gpt-*", ""]')).toBeNull();
    expect(parseModelPatterns('["gpt-*", "  "]')).toBeNull();
  });

  it('should return the parsed array for a valid JSON array of strings', () => {
    const { parseModelPatterns } = loadGuard();
    expect(parseModelPatterns('["*opus*", "gpt-5*"]')).toEqual(['*opus*', 'gpt-5*']);
  });

  it('should reject arrays containing empty strings', () => {
    const { parseModelPatterns } = loadGuard();
    expect(parseModelPatterns('["*opus*", "", "  "]')).toBeNull();
  });
});

describe('configured model policy', () => {
  it.each(['not-json', '{}', '[]', '[""]', '["gpt-*", 42]', '["gpt-*", ""]', ''])(
    'fails closed for an invalid allowed-models value %j',
    value => {
      process.env.AWF_ALLOWED_MODELS = value;
      expect(loadGuard).toThrow('AWF_ALLOWED_MODELS must be a non-empty JSON array of model patterns');
    },
  );

  it.each(['not-json', '["gpt-*", 42]', '["gpt-*", ""]'])(
    'fails closed for an invalid disallowed-models value %j',
    value => {
      process.env.AWF_DISALLOWED_MODELS = value;
      expect(loadGuard).toThrow('AWF_DISALLOWED_MODELS must be a non-empty JSON array of model patterns');
    },
  );
});

describe('isModelPermittedByPolicy', () => {
  it('should permit all models when no policy is configured', () => {
    const { isModelPermittedByPolicy } = loadGuard();
    expect(isModelPermittedByPolicy('claude-opus-4.5', null, null)).toBe(true);
    expect(isModelPermittedByPolicy('gpt-5-codex', null, null)).toBe(true);
  });

  it('should reject models matching a disallowed pattern', () => {
    const { isModelPermittedByPolicy } = loadGuard();
    const disallowed = ['*opus*'];
    expect(isModelPermittedByPolicy('claude-opus-4.5', null, disallowed)).toBe(false);
    expect(isModelPermittedByPolicy('claude-sonnet-4.6', null, disallowed)).toBe(true);
  });

  it('should reject models not matching an allowed pattern', () => {
    const { isModelPermittedByPolicy } = loadGuard();
    const allowed = ['*sonnet*', '*haiku*'];
    expect(isModelPermittedByPolicy('claude-sonnet-4.6', allowed, null)).toBe(true);
    expect(isModelPermittedByPolicy('claude-haiku-3-5', allowed, null)).toBe(true);
    expect(isModelPermittedByPolicy('claude-opus-4.5', allowed, null)).toBe(false);
    expect(isModelPermittedByPolicy('gpt-5-codex', allowed, null)).toBe(false);
  });

  it('should reject models in disallowed list even if also in allowed list', () => {
    const { isModelPermittedByPolicy } = loadGuard();
    const allowed = ['*sonnet*'];
    const disallowed = ['*sonnet*'];
    expect(isModelPermittedByPolicy('claude-sonnet-4.6', allowed, disallowed)).toBe(false);
  });

  it('should be case-insensitive', () => {
    const { isModelPermittedByPolicy } = loadGuard();
    expect(isModelPermittedByPolicy('Claude-Sonnet-4.6', ['*sonnet*'], null)).toBe(true);
    expect(isModelPermittedByPolicy('CLAUDE-OPUS-4.5', null, ['*opus*'])).toBe(false);
  });

  it('should permit models when allowed list is empty/null', () => {
    const { isModelPermittedByPolicy } = loadGuard();
    expect(isModelPermittedByPolicy('any-model', null, null)).toBe(true);
  });
});

describe('getModelPolicyBlockState', () => {
  it.each(['auto', 'copilot/auto', 'github-copilot/auto', 'GITHUB/AUTO', 'auto?effort=high'])(
    'rejects unresolved %s under the default Copilot policy',
    model => {
      const guard = loadGuard();
      expect(guard.getModelPolicyBlockState(model, 'copilot')).toEqual({
        model, reason: 'dynamic_model_unverifiable',
      });
      expect(guard.isModelPermittedByPolicy(model, null, null, 'copilot')).toBe(false);
    },
  );

  it('preserves auto without a policy for other providers', () => {
    const guard = loadGuard();
    expect(guard.getModelPolicyBlockState('auto', 'openai')).toBeNull();
    expect(guard.isModelPermittedByPolicy('auto', null, null, 'openai')).toBe(true);
  });

  it.each(['auto', 'copilot/auto', 'github-copilot/auto', 'GITHUB/AUTO'])(
    'keeps %s fail-closed under a denylist',
    model => {
      process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['github-copilot/*opus*']);
      let guard = loadGuard();
      expect(guard.getModelPolicyBlockState(model, 'copilot')).toEqual({
        model, reason: 'dynamic_model_unverifiable',
      });
      expect(guard.isModelPermittedByPolicy(model, null, ['github/*opus*'], 'copilot')).toBe(false);

      process.env.AWF_ALLOWED_MODELS = JSON.stringify(['github/auto']);
      jest.resetModules();
      guard = loadGuard();
      expect(guard.getModelPolicyBlockState(model, 'copilot')).toBeNull();
      expect(guard.isModelPermittedByPolicy(model, ['github/auto'], ['github/*opus*'], 'copilot')).toBe(true);

      process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['copilot/auto']);
      jest.resetModules();
      expect(loadGuard().getModelPolicyBlockState(model, 'copilot')).toEqual({
        model, reason: 'disallowed',
      });
    },
  );

  it.each(['copilot', 'github-copilot', 'github'])('shares %s-qualified allow and deny matching', prefix => {
    process.env.AWF_ALLOWED_MODELS = JSON.stringify([`${prefix}/*sonnet*`]);
    process.env.AWF_DISALLOWED_MODELS = JSON.stringify([`${prefix}/*4.5`]);
    const guard = loadGuard();
    for (const model of ['claude-sonnet-4.6', 'COPILOT/claude-sonnet-4.6', 'github/claude-sonnet-4.6']) {
      expect(guard.getModelPolicyBlockState(model, 'COPILOT')).toBeNull();
      expect(guard.isModelPermittedByPolicy(model, undefined, undefined, 'copilot')).toBe(true);
    }
    expect(guard.getModelPolicyBlockState('claude-sonnet-4.5', 'copilot').reason).toBe('disallowed');
    expect(guard.getModelPolicyBlockState('claude-sonnet-4.6', 'openai').reason).toBe('not_allowed');
  });

  it('preserves matching without a provider and strips only a recognized prefix', () => {
    const { isModelPermittedByPolicy: permitted } = loadGuard();
    expect(permitted('gpt-5', ['copilot/*'], null)).toBe(false);
    expect(permitted('copilot/gpt-5', ['copilot/*'], null)).toBe(true);
    expect(permitted('auto', null, ['*opus*'])).toBe(true);
    expect(permitted('openai/gpt-5', ['gpt-*'], null, 'copilot')).toBe(false);
    expect(permitted('copilot/copilot/gpt-5', ['copilot/gpt-*'], null, 'copilot')).toBe(false);
    expect(permitted('google/gemini-3', ['gemini/gemini-*'], null, 'gemini')).toBe(true);
  });

  it('threads the provider through common request guards without changing rejection status', () => {
    process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['github/*opus*']);
    const guard = loadGuard();
    const { buildCommonGuardChecks } = require('./common-guard-checks');
    const deps = {
      ...guard,
      getMaxRunsBlockState: () => null,
      getMaxCacheMissesBlockState: () => null,
      getPermissionDeniedBlockState: () => null,
      getAiCreditsBlockState: () => null,
      getModelMultiplierCapBlockState: () => null,
      getRetiredModelBlockState: () => null,
      checkModelPricing: () => null,
    };
    const check = buildCommonGuardChecks(deps, 'claude-opus-4.5', 'copilot')
      .find(entry => entry.eventName === 'model_policy_violation');
    expect(check.block).toEqual({ model: 'claude-opus-4.5', reason: 'disallowed' });
    expect(check.isBlocked(check.block)).toBe(true);
    expect(check.statusCode).toBe(403);
  });

  it.each([
    ['gpt-4o', 'model_policy_violation', 403, 'disallowed'],
    ['gpt-4o-mini', 'model_policy_violation', 403, 'not_allowed'],
    ['gpt-4.1', 'pricing_resolution_error', 500, undefined],
  ])('preserves the guard decision for %s when pricing fails', (model, eventName, statusCode, reason) => {
    process.env.AWF_ALLOWED_MODELS = JSON.stringify(['gpt-4o', 'gpt-4.1']);
    process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['gpt-4o']);
    const guard = loadGuard();
    const { buildCommonGuardChecks } = require('./common-guard-checks');
    const check = buildCommonGuardChecks({
      ...guard,
      getMaxRunsBlockState: () => null,
      getMaxCacheMissesBlockState: () => null,
      getPermissionDeniedBlockState: () => null,
      getAiCreditsBlockState: () => null,
      getModelMultiplierCapBlockState: () => null,
      getRetiredModelBlockState: () => null,
      checkModelPricing: () => ({ error: { type: 'pricing_resolution_error' } }),
    }, model, 'copilot').find(entry => entry.isBlocked(entry.block));
    expect(check.eventName).toBe(eventName);
    expect(check.statusCode).toBe(statusCode);
    expect(check.buildError(check.block).error.type).toBe(eventName);
    expect(check.canDeferForLocalFallback(check.block)).toBe(true);
    if (reason) expect(check.block.reason).toBe(reason);
  });

  it('rejects a provider-qualified disallowed model with 403 before its pricing is checked', () => {
    process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['github-copilot/gpt-4o']);
    const guard = loadGuard();
    const { buildCommonGuardChecks } = require('./common-guard-checks');
    const deps = {
      ...guard,
      getMaxRunsBlockState: () => null,
      getMaxCacheMissesBlockState: () => null,
      getPermissionDeniedBlockState: () => null,
      getAiCreditsBlockState: () => null,
      getModelMultiplierCapBlockState: () => null,
      getRetiredModelBlockState: () => null,
      checkModelPricing: () => ({ error: { type: 'pricing_resolution_error' } }),
    };
    const first = buildCommonGuardChecks(deps, 'gpt-4o', 'copilot').find(entry => entry.isBlocked(entry.block));
    expect(first.eventName).toBe('model_policy_violation');
    expect(first.statusCode).toBe(403);
    const allowed = buildCommonGuardChecks(deps, 'gpt-4.1', 'copilot').find(entry => entry.isBlocked(entry.block));
    expect(allowed.eventName).toBe('pricing_resolution_error');
  });

  it.each([
    ['getModelMultiplierCapBlockState', 'model_multiplier_cap_exceeded', 400],
    ['getRetiredModelBlockState', 'retired_model', 400],
  ])('prioritizes %s over pricing failures', (getter, eventName, statusCode) => {
    const { buildCommonGuardChecks } = require('./common-guard-checks');
    const deps = Object.fromEntries([
      'getMaxRunsBlockState', 'getMaxCacheMissesBlockState', 'getPermissionDeniedBlockState',
      'getAiCreditsBlockState', 'getModelMultiplierCapBlockState', 'getRetiredModelBlockState',
      'getModelPolicyBlockState',
    ].map(name => [name, () => null]));
    const check = buildCommonGuardChecks({
      ...deps,
      [getter]: () => ({ model: 'gpt-4o' }),
      checkModelPricing: () => ({ error: { type: 'pricing_resolution_error' } }),
    }, 'gpt-4o', 'copilot').find(entry => entry.isBlocked(entry.block));
    expect(check.eventName).toBe(eventName);
    expect(check.statusCode).toBe(statusCode);
    expect(check.canDeferForLocalFallback(check.block)).toBe(true);
  });

  it.each(['model_unverifiable', 'dynamic_model_unverifiable'])(
    'never defers a %s block for local fallback', reason => {
      const { buildCommonGuardChecks } = require('./common-guard-checks');
      const checks = buildCommonGuardChecks({
        getMaxRunsBlockState: () => ({ maxExceeded: true }),
        getMaxCacheMissesBlockState: () => null,
        getPermissionDeniedBlockState: () => null,
        getAiCreditsBlockState: () => null,
        getModelMultiplierCapBlockState: () => ({ reason }),
        getRetiredModelBlockState: () => null,
        getModelPolicyBlockState: () => ({ reason }),
        checkModelPricing: () => ({ reason }),
      }, 'auto', 'copilot');
      for (const check of checks.filter(entry => entry.isBlocked(entry.block))) {
        expect(check.canDeferForLocalFallback?.(check.block)).toBeFalsy();
      }
    },
  );

  describe('no policy configured', () => {
    it('should return null for any model', () => {
      const guard = loadGuard();
      expect(guard.getModelPolicyBlockState('claude-opus-4.5')).toBeNull();
      expect(guard.getModelPolicyBlockState('gpt-5-codex')).toBeNull();
      expect(guard.getModelPolicyBlockState(null)).toBeNull();
    });
  });

  describe('disallowedModels only', () => {
    beforeEach(() => {
      process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['*opus*']);
    });

    it('should return block state for a disallowed model', () => {
      const guard = loadGuard();
      const result = guard.getModelPolicyBlockState('claude-opus-4.5');
      expect(result).not.toBeNull();
      expect(result.model).toBe('claude-opus-4.5');
      expect(result.reason).toBe('disallowed');
    });

    it('should return null for a non-disallowed model', () => {
      const guard = loadGuard();
      expect(guard.getModelPolicyBlockState('claude-sonnet-4.6')).toBeNull();
    });

    it('should fail closed for auto because its selected model cannot be checked', () => {
      const guard = loadGuard();
      expect(guard.getModelPolicyBlockState('auto')).toEqual({
        model: 'auto',
        reason: 'dynamic_model_unverifiable',
      });
    });

    it('should handle multiple disallowed patterns', () => {
      process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['*opus*', 'gpt-5*']);
      const guard = loadGuard();
      expect(guard.getModelPolicyBlockState('claude-opus-4.5')).not.toBeNull();
      expect(guard.getModelPolicyBlockState('gpt-5-codex')).not.toBeNull();
      expect(guard.getModelPolicyBlockState('claude-sonnet-4.6')).toBeNull();
    });
  });

  describe('allowedModels only', () => {
    beforeEach(() => {
      process.env.AWF_ALLOWED_MODELS = JSON.stringify(['*sonnet*', '*haiku*']);
    });

    it('should return null for an allowed model', () => {
      const guard = loadGuard();
      expect(guard.getModelPolicyBlockState('claude-sonnet-4.6')).toBeNull();
      expect(guard.getModelPolicyBlockState('claude-haiku-3-5')).toBeNull();
    });

    it('should return block state for a model not in the allowed list', () => {
      const guard = loadGuard();
      const result = guard.getModelPolicyBlockState('claude-opus-4.5');
      expect(result).not.toBeNull();
      expect(result.model).toBe('claude-opus-4.5');
      expect(result.reason).toBe('not_allowed');
    });

    it('should return null for null model', () => {
      const guard = loadGuard();
      expect(guard.getModelPolicyBlockState(null)).toBeNull();
    });
  });

  describe('both allowedModels and disallowedModels', () => {
    beforeEach(() => {
      process.env.AWF_ALLOWED_MODELS = JSON.stringify(['*claude*']);
      process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['*opus*']);
    });

    describe('explicit auto opt-in', () => {
      it('should allow auto when it is explicitly allowed alongside a denylist', () => {
        process.env.AWF_ALLOWED_MODELS = JSON.stringify(['auto', '*sonnet*']);
        process.env.AWF_DISALLOWED_MODELS = JSON.stringify(['*opus*']);
        const guard = loadGuard();
        expect(guard.getModelPolicyBlockState('auto')).toBeNull();
      });
    });

    it('should block a model in the disallowed list even if it matches allowed', () => {
      const guard = loadGuard();
      const result = guard.getModelPolicyBlockState('claude-opus-4.5');
      expect(result).not.toBeNull();
      expect(result.reason).toBe('disallowed');
    });

    it('should block a model not in the allowed list', () => {
      const guard = loadGuard();
      const result = guard.getModelPolicyBlockState('gpt-5-codex');
      expect(result).not.toBeNull();
      expect(result.reason).toBe('not_allowed');
    });

    it('should allow a model that matches allowed and does not match disallowed', () => {
      const guard = loadGuard();
      expect(guard.getModelPolicyBlockState('claude-sonnet-4.6')).toBeNull();
    });
  });
});

describe('buildModelPolicyError', () => {
  it('should build a disallowed error message', () => {
    const { buildModelPolicyError } = loadGuard();
    const result = buildModelPolicyError({ model: 'claude-opus-4.5', reason: 'disallowed' });
    expect(result.error.type).toBe('model_policy_violation');
    expect(result.error.model).toBe('claude-opus-4.5');
    expect(result.error.reason).toBe('disallowed');
    expect(result.error.message).toContain('explicitly disallowed');
  });

  it('should build a not_allowed error message', () => {
    const { buildModelPolicyError } = loadGuard();
    const result = buildModelPolicyError({ model: 'gpt-5-codex', reason: 'not_allowed' });
    expect(result.error.type).toBe('model_policy_violation');
    expect(result.error.model).toBe('gpt-5-codex');
    expect(result.error.reason).toBe('not_allowed');
    expect(result.error.message).toContain('allowed models policy');
  });
});
