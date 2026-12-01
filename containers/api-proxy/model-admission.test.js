'use strict';

const ENV_KEYS = [
  'AWF_ALLOWED_MODELS',
  'AWF_DISALLOWED_MODELS',
  'AWF_MAX_MODEL_MULTIPLIER',
  'AWF_MODEL_MULTIPLIERS',
  'AWF_DEFAULT_MODEL_MULTIPLIER',
  'AWF_MAX_AI_CREDITS',
  'AWF_DEFAULT_AI_CREDITS_PRICING',
  'AWF_MAX_RUNS',
  'AWF_MODEL_FALLBACK',
  'AWF_FALLBACK_MODELS',
  'COPILOT_PROVIDER_API_KEY',
];

const savedEnv = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));

function loadModules(env = {}) {
  jest.resetModules();
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);

  const admission = require('./model-admission');
  const selector = require('./tier-model-selector');
  const executorMod = require('./routing-provider-executor');
  const recovery = require('./model-recovery');
  const eligibility = require('./model-eligibility');
  const identity = require('./model-identity');
  const catalogue = require('./routing-catalogue');
  const runtimeCatalog = require('./runtime-model-catalog');
  const aiCredits = require('./guards/ai-credits-guard');
  const maxRuns = require('./guards/max-runs-guard');
  const multiplier = require('./guards/max-model-multiplier-guard');

  aiCredits.resetAiCreditsGuardForTests();
  maxRuns.resetMaxRunsGuardForTests();
  multiplier.resetMaxModelMultiplierGuardForTests();
  eligibility.proxyEligibilityStore.replaceTrustedEvidence({});
  runtimeCatalog.replaceRuntimeModels('copilot', []);

  return {
    admission,
    selector,
    executorMod,
    recovery,
    eligibility,
    identity,
    catalogue,
    runtimeCatalog,
    aiCredits,
    maxRuns,
  };
}

function makeCopilotRecord(id, overrides = {}) {
  return {
    id,
    supportedEndpoints: ['/chat/completions', '/responses'],
    supportedReasoningEfforts: ['medium'],
    capabilities: { supports: { streaming: true, tool_calls: true } },
    ...overrides,
  };
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

describe('shared per-model admission (model-admission.js)', () => {
  it('requires an explicit static or live mode', () => {
    const { admission } = loadModules();
    expect(() => admission.evaluateModelAdmission('claude-sonnet-4.6', 'copilot'))
      .toThrow(/Invalid model admission mode/i);
    expect(() => admission.evaluateModelAdmission('claude-sonnet-4.6', 'copilot', { mode: 'invalid' }))
      .toThrow(/Invalid model admission mode/i);
  });

  it('agrees across selector, router fallback, and automatic recovery on one shared fixture', () => {
    const mods = loadModules({
      AWF_DISALLOWED_MODELS: JSON.stringify(['claude-opus-4.6']),
      AWF_MAX_MODEL_MULTIPLIER: '2',
      AWF_MODEL_MULTIPLIERS: JSON.stringify({ 'gpt-5.3-codex': 5 }),
      // Tiny exact-decimal budget verifies all three callers use exact budget detection.
      AWF_MAX_AI_CREDITS: '1e-350',
    });

    const { identity: harnessBlockedIdentity } = mods.identity.resolveModelIdentity('gpt-5.4', 'copilot');
    mods.eligibility.proxyEligibilityStore.replaceTrustedEvidence({
      models: [{
        identity: harnessBlockedIdentity,
        harnesses: [{
          name: 'copilot',
          scheme: 'semver',
          minimum: '9.0.0',
          scope: { provider: 'copilot', channel: 'copilot-api' },
        }],
      }],
      executionEnvironment: 'actual-agent',
      observations: [{
        name: 'copilot',
        scheme: 'semver',
        version: '1.0.0',
        scope: { provider: 'copilot', channel: 'copilot-api' },
        environment: 'actual-agent',
        verified: true,
        actual: true,
      }],
    });

    const fixtureModels = [
      'gpt-5-codex',            // retired
      'claude-opus-4.6',        // disallowed by model policy
      'gpt-5.3-codex',          // exceeds max-model-multiplier cap
      'unpriced-model',         // no verified pricing under AI-credit budget
      'gpt-5.4',                // harness-incompatible
      'claude-sonnet-4.6',      // admitted
    ];
    const runtimeRecords = fixtureModels.map(id => makeCopilotRecord(id));
    const runtimeCatalog = { copilot: runtimeRecords };
    mods.runtimeCatalog.replaceRuntimeModels('copilot', runtimeRecords);

    const codingTiers = Object.fromEntries(
      fixtureModels.map((id, idx) => [
        id,
        { tier: 'standard', releaseDate: `2026-11-${String(20 - idx).padStart(2, '0')}` },
      ]),
    );
    const snapshot = mods.catalogue.buildNormalizedCatalogueSnapshot({
      provider: 'copilot',
      discoveredModels: fixtureModels,
      runtimeModels: runtimeRecords,
    });

    const selectorAdmitted = mods.selector.selectTierFallbackCandidates({
      catalogue: snapshot,
      endpoints: ['/chat/completions'],
      supportedEfforts: ['medium'],
      allowEmptySupportedEfforts: true,
      codingTiers,
      pricingCatalogue: null,
      runtimeCatalog,
    }).map(entry => entry.wireModel);

    const executor = mods.executorMod.createRoutingProviderExecutor({
      getAdapter: () => ({ isEnabled: () => true }),
      proxyRequest: jest.fn(),
      checkRateLimit: () => false,
    });
    const routerFallbackAdmitted = fixtureModels.filter(wireModel => {
      try {
        executor.checkBeforePrimary({
          selection: {
            provider: 'copilot',
            wire_model: wireModel,
            selection_source: 'fallback',
          },
          awfCatalogue: null,
        });
        return true;
      } catch {
        return false;
      }
    });

    const recoveryAdmitted = mods.recovery.getAutomaticRecoveryCandidates({
      model: 'original-unavailable-model',
      provider: 'copilot',
      body: Buffer.from(JSON.stringify({
        model: 'original-unavailable-model',
        messages: [{ role: 'user', content: 'hi' }],
      })),
      url: '/v1/chat/completions',
      req: {
        url: '/v1/chat/completions',
        awfCatalogue: null,
        awfRuntimePricing: runtimeCatalog,
      },
    });

    expect(selectorAdmitted).toEqual(['claude-sonnet-4.6']);
    expect(routerFallbackAdmitted).toEqual(['claude-sonnet-4.6']);
    expect(recoveryAdmitted).toEqual(['claude-sonnet-4.6']);
  });

  it('preserves recovery admission for configured_default tariffs under a credit budget while selector and router fallback keep rejecting them', () => {
    const mods = loadModules({
      AWF_MAX_AI_CREDITS: '10',
      AWF_DEFAULT_AI_CREDITS_PRICING: JSON.stringify({ input: 3, output: 15 }),
    });
    const runtimeRecords = [makeCopilotRecord('unpriced-default-only')];
    const runtimeCatalog = { copilot: runtimeRecords };
    mods.runtimeCatalog.replaceRuntimeModels('copilot', runtimeRecords);

    expect(mods.selector.passesStaticModelPreflight('unpriced-default-only', 'copilot', {
      pricingCatalogue: null,
      runtimeCatalog,
    })).toBe(false);

    const executor = mods.executorMod.createRoutingProviderExecutor({
      getAdapter: () => ({ isEnabled: () => true }),
      proxyRequest: jest.fn(),
      checkRateLimit: () => false,
    });
    expect(() => executor.checkBeforePrimary({
      selection: { provider: 'copilot', wire_model: 'unpriced-default-only', selection_source: 'fallback' },
      awfCatalogue: null,
    })).toThrow(/verified pricing/i);

    const recoveryAdmitted = mods.recovery.getAutomaticRecoveryCandidates({
      model: 'original-unavailable-model',
      provider: 'copilot',
      body: Buffer.from(JSON.stringify({ model: 'original-unavailable-model', messages: [] })),
      url: '/v1/chat/completions',
      req: { url: '/v1/chat/completions', awfCatalogue: null, awfRuntimePricing: runtimeCatalog },
    });
    expect(recoveryAdmitted).toEqual(['unpriced-default-only']);
  });

  it('skips live guard callback for unpriced recovery candidates under an AI-credit budget', () => {
    const mods = loadModules({ AWF_MAX_AI_CREDITS: '10' });
    const runtimeRecords = [
      makeCopilotRecord('unpriced-a'),
      makeCopilotRecord('unpriced-b'),
      makeCopilotRecord('claude-sonnet-4.6'),
    ];
    const runtimeCatalog = { copilot: runtimeRecords };
    mods.runtimeCatalog.replaceRuntimeModels('copilot', runtimeRecords);

    const isPermitted = jest.fn(() => true);
    const recoveryAdmitted = mods.recovery.getAutomaticRecoveryCandidates({
      model: 'original-unavailable-model',
      provider: 'copilot',
      body: Buffer.from(JSON.stringify({ model: 'original-unavailable-model', messages: [] })),
      url: '/v1/chat/completions',
      req: { url: '/v1/chat/completions', awfCatalogue: null, awfRuntimePricing: runtimeCatalog },
      isPermitted,
    });

    expect(recoveryAdmitted).toEqual(['claude-sonnet-4.6']);
    expect(isPermitted.mock.calls).toEqual([['claude-sonnet-4.6', 'copilot']]);
  });

  it('does not let invalid default pricing block live routes with verified tariffs', () => {
    const mods = loadModules({
      AWF_DEFAULT_AI_CREDITS_PRICING: JSON.stringify({ input: 'not-a-number', output: 15 }),
    });
    const runtimeRecords = [makeCopilotRecord('claude-sonnet-4.6')];
    const runtimeCatalog = { copilot: runtimeRecords };
    mods.runtimeCatalog.replaceRuntimeModels('copilot', runtimeRecords);

    const executor = mods.executorMod.createRoutingProviderExecutor({
      getAdapter: () => ({ isEnabled: () => true }),
      proxyRequest: jest.fn(),
      checkRateLimit: () => false,
    });
    expect(() => executor.checkBeforePrimary({
      selection: { provider: 'copilot', wire_model: 'claude-sonnet-4.6', selection_source: 'router' },
      awfCatalogue: null,
    })).not.toThrow();
    expect(() => executor.checkBeforePrimary({
      selection: { provider: 'copilot', wire_model: 'claude-sonnet-4.6', selection_source: 'fallback' },
      awfCatalogue: null,
    })).not.toThrow();

    // Static preflight stays fail-closed on invalid config without latching pricingFailure.
    expect(mods.selector.passesStaticModelPreflight('claude-sonnet-4.6', 'copilot', {
      pricingCatalogue: null,
      runtimeCatalog,
    })).toBe(false);
    expect(mods.aiCredits.checkModelPricing(null)).toBeNull();
  });

  it('lets injected live guard overrides control multiplier-cap enforcement', () => {
    const mods = loadModules({
      AWF_MAX_MODEL_MULTIPLIER: '2',
      AWF_MODEL_MULTIPLIERS: JSON.stringify({ 'gpt-5.3-codex': 5 }),
    });
    const runtimeRecords = [makeCopilotRecord('gpt-5.3-codex')];
    const runtimeCatalog = { copilot: runtimeRecords };
    mods.runtimeCatalog.replaceRuntimeModels('copilot', runtimeRecords);

    const executor = mods.executorMod.createRoutingProviderExecutor({
      getAdapter: () => ({ isEnabled: () => true }),
      proxyRequest: jest.fn(),
      checkRateLimit: () => false,
      getGuardChecks: () => [],
    });
    expect(() => executor.checkBeforePrimary({
      selection: { provider: 'copilot', wire_model: 'gpt-5.3-codex', selection_source: 'router' },
      awfCatalogue: null,
    })).not.toThrow();

    const recoveryAdmitted = mods.recovery.getAutomaticRecoveryCandidates({
      model: 'original-unavailable-model',
      provider: 'copilot',
      body: Buffer.from(JSON.stringify({ model: 'original-unavailable-model', messages: [] })),
      url: '/v1/chat/completions',
      req: { url: '/v1/chat/completions', awfCatalogue: null, awfRuntimePricing: runtimeCatalog },
      isPermitted: () => true,
    });
    expect(recoveryAdmitted).toEqual(['gpt-5.3-codex']);
  });

  it('applies runtime-only live blocks to routing and recovery without affecting the read-only selector', () => {
    const mods = loadModules({
      AWF_MAX_RUNS: '1',
      AWF_MAX_MODEL_MULTIPLIER: '2',
      AWF_MODEL_MULTIPLIERS: JSON.stringify({ 'gpt-5.3-codex': 5 }),
    });

    const runtimeRecords = [
      makeCopilotRecord('gpt-5.3-codex'),
      makeCopilotRecord('claude-sonnet-4.6'),
    ];
    const runtimeCatalog = { copilot: runtimeRecords };
    mods.runtimeCatalog.replaceRuntimeModels('copilot', runtimeRecords);

    // Exhaust the live per-run invocation counter.
    mods.maxRuns.applyMaxRunsInvocation();

    // Read-only selector stays unaffected by live run-wide counters.
    expect(mods.selector.passesStaticModelPreflight('claude-sonnet-4.6', 'copilot', {
      pricingCatalogue: null,
      runtimeCatalog,
    })).toBe(true);

    const executor = mods.executorMod.createRoutingProviderExecutor({
      getAdapter: () => ({ isEnabled: () => true }),
      proxyRequest: jest.fn(),
      checkRateLimit: () => false,
    });
    // Live routing fails with max_runs_exceeded on an otherwise eligible model.
    expect(() => executor.checkBeforePrimary({
      selection: { provider: 'copilot', wire_model: 'claude-sonnet-4.6', selection_source: 'fallback' },
      awfCatalogue: null,
    })).toThrow(/Maximum LLM invocations exceeded/i);
    // Terminal live block also takes precedence over a skippable per-model cap violation.
    let thrown;
    try {
      executor.checkBeforePrimary({
        selection: { provider: 'copilot', wire_model: 'gpt-5.3-codex', selection_source: 'fallback' },
        awfCatalogue: null,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({ code: 'max_runs_exceeded' });

    // Live recovery is also blocked by the exhausted run counter.
    const recoveryAdmitted = mods.recovery.getAutomaticRecoveryCandidates({
      model: 'original-unavailable-model',
      provider: 'copilot',
      body: Buffer.from(JSON.stringify({ model: 'original-unavailable-model', messages: [] })),
      url: '/v1/chat/completions',
      req: { url: '/v1/chat/completions', awfCatalogue: null, awfRuntimePricing: runtimeCatalog },
    });
    expect(recoveryAdmitted).toEqual([]);
  });

  it('keeps recovery-specific request compatibility layered on top of shared admission', () => {
    const mods = loadModules();
    const runtimeRecords = [
      makeCopilotRecord('claude-sonnet-4.6', {
        capabilities: { supports: { streaming: true, tool_calls: false } },
      }),
      makeCopilotRecord('gpt-5.3-codex', {
        capabilities: { supports: { streaming: true, tool_calls: true } },
      }),
    ];
    const runtimeCatalog = { copilot: runtimeRecords };
    mods.runtimeCatalog.replaceRuntimeModels('copilot', runtimeRecords);

    // Shared admission admits both models on its own.
    expect(mods.admission.evaluateModelAdmission('claude-sonnet-4.6', 'copilot', {
      mode: mods.admission.ADMISSION_MODES.LIVE,
      pricingOptions: { catalogue: null, runtimeCatalog },
    }).admitted).toBe(true);

    // Recovery still filters out the candidate lacking tool_calls for a tool request.
    const recoveryAdmitted = mods.recovery.getAutomaticRecoveryCandidates({
      model: 'original-unavailable-model',
      provider: 'copilot',
      body: Buffer.from(JSON.stringify({
        model: 'original-unavailable-model',
        messages: [{ role: 'user', content: 'run tool' }],
        tools: [{ type: 'function', function: { name: 'ls', parameters: {} } }],
      })),
      url: '/v1/chat/completions',
      req: { url: '/v1/chat/completions', awfCatalogue: null, awfRuntimePricing: runtimeCatalog },
    });
    expect(recoveryAdmitted).toEqual(['gpt-5.3-codex']);
  });
});
