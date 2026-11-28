'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  buildRoutingCandidates, normalizePolicyList, resolvePrimaryRank, shortlistPrimaryOptions,
} = require('./routing-candidates');
const { createRoutingCatalogue, normalizeModel } = require('./routing-catalogue');
const { lookupExactModelEndpoints, lookupModelEndpoints } = require('./model-api-mapping');
const { toRouteCandidates, validateRouteResponse } = require('./routing-contract');

function model(id, overrides = {}) {
  return { id, efforts: ['low', 'high'], protocols: ['responses', 'chat-completions'], ...overrides };
}

function catalogue(models, provider = 'copilot') {
  return { provider, configured: true, discovery: 'complete', models };
}

function build(models, policy, provider = 'copilot', candidateModels) {
  return buildRoutingCandidates({ catalogue: catalogue(models, provider), policy, candidateModels });
}

describe('routing candidates', () => {
  it('keeps the first effort per base without removing sibling efforts from the full eligible rank', () => {
    const { fullRank } = require('./fixtures/routing-options/three-efforts.json');
    const pool = build([model('model-a', { efforts: ['low', 'medium', 'high'] }),
      model('model-b', { efforts: ['high'] }), model('model-c', { efforts: ['medium'] })]);
    const route = validateRouteResponse({ ranked_choices: fullRank }, pool.choices);
    const resolved = resolvePrimaryRank(route.ranked_choices, pool);
    expect(resolved).toEqual(fullRank);
    expect(resolved[0]).toBe(pool.byId[fullRank[0].id].choice);
    expect(shortlistPrimaryOptions(resolved)).toEqual([fullRank[0], fullRank[3], fullRank[4]]);
  });

  it('refills from the full eligible rank after suspensions and supports K above the pilot value', () => {
    const { fullRank } = require('./fixtures/routing-options/three-efforts.json');
    const fourthBase = { id: 'fourth-base', model: 'github-copilot/model-d', effort: 'high' };
    const rank = [...fullRank, fourthBase];
    expect(shortlistPrimaryOptions(rank)).toEqual([fullRank[0], fullRank[3], fullRank[4]]);
    expect(shortlistPrimaryOptions(rank, 4)).toEqual([fullRank[0], fullRank[3], fullRank[4], fourthBase]);
    const surviving = rank.filter(choice => choice.model !== fullRank[0].model);
    expect(shortlistPrimaryOptions(surviving)).toEqual([fullRank[3], fullRank[4], fourthBase]);
  });

  it('excludes retired Copilot candidates without changing public IDs or native mappings', () => {
    const pool = build([
      model('gpt-5-codex'), model('github-copilot/GPT-5-CODEX?effort=high'),
      model('gpt-5.3-codex'),
    ]);
    expect(pool.choices.map(choice => choice.model)).toEqual([
      'github-copilot/gpt-5.3-codex', 'github-copilot/gpt-5.3-codex',
    ]);
    expect(Object.values(pool.byId).every(mapping => mapping.wireModel === 'gpt-5.3-codex')).toBe(true);
    expect(() => build([model('gpt-5-codex')], { allowedModels: ['*'] }))
      .toThrow(expect.objectContaining({ code: 'model_policy_violation' }));
    // Copilot's retirement of gpt-5-codex does not block OpenAI when OpenAI advertises live endpoints.
    expect(build([
      normalizeModel('gpt-5-codex', { supportedEndpoints: ['/responses'], supportedReasoningEfforts: ['low', 'high'] }, 'openai'),
    ], undefined, 'openai').choices).toHaveLength(2);
    // Shut-down OpenAI gpt-5-codex has no affirmative maintained exact protocol fact.
    expect(lookupExactModelEndpoints('gpt-5-codex', 'openai')).toBeNull();
  });

  it('does not apply bare-model retirement facts to a distinct native Copilot ID', () => {
    expect(build([model('copilot/gpt-5-codex')]).choices.map(choice => choice.model))
      .toContain('github-copilot/copilot/gpt-5-codex');
  });

  it('builds frozen exact choices and native mappings', () => {
    const models = [
      model('gpt-test', { contextWindow: 128_000 }),
      model('claude-test', { efforts: [] }),
    ];
    const pool = build(models);
    expect(pool.choices).toEqual([
      { id: 'choice-0001', model: 'github-copilot/claude-test' },
      { id: 'choice-0002', model: 'github-copilot/gpt-test', effort: 'high' },
      { id: 'choice-0003', model: 'github-copilot/gpt-test', effort: 'low' },
    ]);
    expect(Object.getPrototypeOf(pool.byId)).toBeNull();
    expect(pool.byId['choice-0002']).toEqual({
      choice: pool.choices[1], provider: 'copilot', wireModel: 'gpt-test',
      effort: 'high', protocol: 'responses', contextWindow: 128_000,
    });

    expect(pool.byId['choice-0001']).toEqual({
      choice: pool.choices[0], provider: 'copilot', wireModel: 'claude-test', protocol: 'chat-completions',
    });
    expect(Object.isFrozen(pool)).toBe(true);
    expect(Object.isFrozen(pool.choices)).toBe(true);
    expect(Object.isFrozen(pool.byId)).toBe(true);
    for (const choice of pool.choices) {
      expect(Object.isFrozen(choice)).toBe(true);
      expect(Object.isFrozen(pool.byId[choice.id])).toBe(true);
      expect(pool.byId[choice.id].choice).toBe(choice);
    }
    expect(build([...models].reverse())).toEqual(pool);
    expect(validateRouteResponse({ ranked_choices: pool.choices }, pool.choices).ranked_choices).toBe(pool.choices);
    expect(toRouteCandidates(pool)[1].context_window).toBe(128_000);
  });

  it.each([
    ['openai', 'gpt-5.4', ['none', 'low', 'medium', 'high', 'xhigh'], ['responses']],
    ['anthropic', 'claude-opus-5-5', ['low', 'medium', 'high', 'max'], ['messages']],
  ])('preserves the provider identity and protocol for %s candidates', (provider, id, efforts, protocols) => {
    const pool = build([model(id, {
      efforts,
      protocols: provider === 'openai' ? ['responses', 'chat-completions'] : protocols,
      contextWindow: 1_000_000,
    })], undefined, provider);
    expect(pool.choices.every(choice => choice.model.startsWith(`${provider}/`))).toBe(true);
    expect(Object.values(pool.byId).every(mapping => mapping.provider === provider)).toBe(true);
    expect(Object.values(pool.byId).every(mapping => mapping.protocol === protocols[0])).toBe(true);
    expect(Object.values(pool.byId).every(mapping => mapping.contextWindow === 1_000_000)).toBe(true);
  });

  it('includes every advertised effort without inventing a default', () => {
    const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    const pool = build([model('gpt-test', { efforts })]);
    expect(pool.choices.map(choice => choice.effort)).toEqual([...efforts].sort());
    expect(build([model('gpt-test', { efforts: [...efforts].reverse() })])).toEqual(pool);
  });

  it('keeps omitted effort distinct from explicit none', () => {
    const pool = build([model('empty', { efforts: [] }), model('none', { efforts: ['none'] })]);
    expect(pool.choices[0]).not.toHaveProperty('effort');
    expect(pool.byId['choice-0001']).not.toHaveProperty('effort');
    expect(pool.byId['choice-0001'].protocol).toBe('chat-completions');
    expect(pool.choices[1].effort).toBe('none');
    expect(pool.byId['choice-0002'].protocol).toBe('responses');
  });

  it('excludes Copilot models unavailable in the model picker, even when explicitly allowed', () => {
    const pool = build([
      model('internal', { modelPickerEnabled: false }),
      model('public'),
    ], { allowedModels: ['internal', 'public'] });
    expect(pool.choices.map(choice => choice.model)).toEqual([
      'github-copilot/public', 'github-copilot/public',
    ]);
    expect(() => build(
      [model('internal', { modelPickerEnabled: false })],
      { allowedModels: ['internal'] },
    )).toThrow(expect.objectContaining({ code: 'no_route' }));
  });

  it('prefers Copilot chat-completions for reasoning models that also offer Messages', () => {
    const pool = build([
      model('both', { efforts: ['none'] }),
      model('chat', { efforts: [], protocols: ['chat-completions'] }),
      model('effort-chat', { efforts: ['low'], protocols: ['chat-completions'] }),
      model('claude', {
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
        protocols: ['messages', 'chat-completions'],
      }),
      model('wrong-empty', { efforts: [], protocols: ['responses'] }),
    ]);
    expect(pool.choices.map(choice => choice.model)).toEqual([
      'github-copilot/both',
      'github-copilot/chat',
      'github-copilot/claude',
      'github-copilot/claude',
      'github-copilot/claude',
      'github-copilot/claude',
      'github-copilot/claude',
      'github-copilot/effort-chat',
    ]);
    expect(Object.values(pool.byId).map(mapping => mapping.protocol)).toEqual([
      'responses',
      'chat-completions',
      'chat-completions',
      'chat-completions',
      'chat-completions',
      'chat-completions',
      'chat-completions',
      'chat-completions',
    ]);
  });

  it.each(['*sonnet*', 'copilot/*sonnet*', 'github-copilot/*sonnet*', 'github/*sonnet*'])(
    'supports native and provider-qualified policy patterns with deny precedence: %s',
    pattern => {
      const pool = build([model('claude-sonnet-4.6'), model('claude-sonnet-4.5'), model('gpt-test')], {
        allowedModels: [` ${pattern} `], disallowedModels: ['github/*4.5'],
      });
      expect(pool.choices.map(choice => choice.model)).toEqual([
        'github-copilot/claude-sonnet-4.6', 'github-copilot/claude-sonnet-4.6',
      ]);
    },
  );

  it('limits route choices to candidateModels while retaining the wider model policy', () => {
    const pool = build([
      model('claude-haiku-4.5'),
      model('gpt-5.6-luna'),
      model('claude-opus-5'),
    ], {
      allowedModels: ['*'],
      disallowedModels: ['*opus*'],
    }, 'copilot', ['claude-haiku-*']);

    expect(pool.choices.map(choice => choice.model)).toEqual([
      'github-copilot/claude-haiku-4.5',
      'github-copilot/claude-haiku-4.5',
    ]);
  });

  it('intersects routing candidates with the policy allowlist and denylist', () => {
    const pool = build([
      model('gpt-allowed'),
      model('gpt-blocked'),
      model('claude-haiku-4.5'),
    ], {
      allowedModels: ['gpt-*'],
      disallowedModels: ['gpt-blocked'],
    }, 'copilot', ['*']);

    expect(pool.choices.map(choice => choice.model)).toEqual([
      'github-copilot/gpt-allowed',
      'github-copilot/gpt-allowed',
    ]);
  });

  it('returns no route when candidateModels excludes every policy-permitted model', () => {
    expect(() => build([model('gpt-allowed')], { allowedModels: ['*'] }, 'copilot', ['claude-*']))
      .toThrow(expect.objectContaining({ code: 'no_route', retryable: false }));
  });

  describe('engine endpoint filtering', () => {
    function buildWithEndpoints(models, endpoints, provider = 'copilot') {
      return buildRoutingCandidates({
        catalogue: catalogue(models, provider),
        endpoints,
      });
    }

    it('restricts Codex-like Responses-only runs to Responses models and excludes Chat-only and Messages-only models', () => {
      const pool = buildWithEndpoints([
        model('gpt-responses', { efforts: ['medium'], protocols: ['responses'] }),
        model('gpt-dual', { efforts: ['medium'], protocols: ['chat-completions', 'responses'] }),
        model('effortless-responses', { efforts: [], protocols: ['responses'] }),
        model('chat-only', { efforts: ['medium'], protocols: ['chat-completions'] }),
        model('claude-haiku-4.5', { efforts: [], protocols: ['chat-completions', 'messages'] }),
        model('messages-only', { efforts: ['medium'], protocols: ['messages'] }),
      ], ['/responses']);

      expect(pool.choices.map(choice => choice.model)).toEqual([
        'github-copilot/effortless-responses',
        'github-copilot/gpt-dual',
        'github-copilot/gpt-responses',
      ]);
      expect(Object.values(pool.byId).every(mapping => mapping.protocol === 'responses')).toBe(true);
    });

    it('selects Messages for Claude-on-Copilot models including effortless Haiku and excludes non-Messages models', () => {
      const pool = buildWithEndpoints([
        model('claude-sonnet-4.6', { efforts: ['low', 'medium'], protocols: ['chat-completions', 'messages'] }),
        model('claude-haiku-4.5', { efforts: [], protocols: ['chat-completions', 'messages'] }),
        model('claude-messages-only', { efforts: [], protocols: ['messages'] }),
        model('gpt-5.4', { efforts: ['medium'], protocols: ['responses', 'chat-completions'] }),
      ], ['/v1/messages']);

      expect(pool.choices.map(choice => choice.model)).toEqual([
        'github-copilot/claude-haiku-4.5',
        'github-copilot/claude-messages-only',
        'github-copilot/claude-sonnet-4.6',
        'github-copilot/claude-sonnet-4.6',
      ]);
      expect(Object.values(pool.byId).every(mapping => mapping.protocol === 'messages')).toBe(true);
    });

    it('excludes Messages-only models for Copilot CLI endpoints while preserving effort-aware preference', () => {
      const pool = buildWithEndpoints([
        model('gpt-dual', { efforts: ['medium'], protocols: ['responses', 'chat-completions'] }),
        model('effortless-dual', { efforts: [], protocols: ['responses', 'chat-completions'] }),
        model('claude-dual', { efforts: ['medium'], protocols: ['chat-completions', 'messages'] }),
        model('messages-only', { efforts: ['medium'], protocols: ['messages'] }),
      ], ['/responses', '/chat/completions']);

      expect(pool.choices.map(choice => choice.model)).toEqual([
        'github-copilot/claude-dual',
        'github-copilot/effortless-dual',
        'github-copilot/gpt-dual',
      ]);
      expect(Object.values(pool.byId).map(mapping => mapping.protocol)).toEqual([
        'chat-completions',
        'chat-completions',
        'responses',
      ]);
    });

    it('treats endpoints as an unordered allowlist for multi-endpoint engines such as Pi', () => {
      const models = [
        model('gpt-dual', { efforts: ['medium'], protocols: ['responses', 'chat-completions'] }),
        model('claude-dual', { efforts: ['medium'], protocols: ['chat-completions', 'messages'] }),
        model('claude-haiku-4.5', { efforts: [], protocols: ['chat-completions', 'messages'] }),
        model('messages-only', { efforts: ['medium'], protocols: ['messages'] }),
      ];
      const first = buildWithEndpoints(models, ['/v1/messages', '/responses', '/chat/completions']);
      const permuted = buildWithEndpoints(models, ['/chat/completions', '/v1/messages', '/responses']);

      expect(first).toEqual(permuted);
      expect(Object.values(first.byId).map(mapping => [mapping.wireModel, mapping.protocol])).toEqual([
        ['claude-dual', 'chat-completions'],
        ['claude-haiku-4.5', 'chat-completions'],
        ['gpt-dual', 'responses'],
        ['messages-only', 'messages'],
      ]);
    });

    it('enforces Anthropic provider Messages requirement against configured endpoints', () => {
      const anthropicModel = model('claude-sonnet-5', { efforts: ['medium'], protocols: ['messages'] });
      expect(() => buildWithEndpoints([anthropicModel], ['/responses'], 'anthropic'))
        .toThrow(expect.objectContaining({ code: 'no_route', retryable: false }));

      const pool = buildWithEndpoints([anthropicModel], ['/v1/messages'], 'anthropic');
      expect(pool.choices).toEqual([
        { id: 'choice-0001', model: 'anthropic/claude-sonnet-5', effort: 'medium' },
      ]);
      expect(pool.byId['choice-0001'].protocol).toBe('messages');
    });

    it('throws no_route when endpoints exclude every permitted model', () => {
      expect(() => buildWithEndpoints([
        model('chat-only', { efforts: ['medium'], protocols: ['chat-completions'] }),
      ], ['/responses'])).toThrow(expect.objectContaining({ code: 'no_route', retryable: false }));
    });
  });

  describe('client effort constraints', () => {
    it('preserves existing candidate choices when supportedEfforts and allowNoEffort are absent', () => {
      const models = [
        model('claude-haiku-4.5', { efforts: [], protocols: ['chat-completions'] }),
        model('claude-opus-4.7', { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], protocols: ['responses'] }),
      ];
      const baseline = buildRoutingCandidates({ catalogue: catalogue(models) });
      const explicitDefault = buildRoutingCandidates({
        catalogue: catalogue(models),
        supportedEfforts: undefined,
        allowNoEffort: true,
      });

      expect(baseline).toEqual(explicitDefault);
      expect(baseline.choices).toEqual([
        { id: 'choice-0001', model: 'github-copilot/claude-haiku-4.5' },
        { id: 'choice-0002', model: 'github-copilot/claude-opus-4.7', effort: 'high' },
        { id: 'choice-0003', model: 'github-copilot/claude-opus-4.7', effort: 'low' },
        { id: 'choice-0004', model: 'github-copilot/claude-opus-4.7', effort: 'max' },
        { id: 'choice-0005', model: 'github-copilot/claude-opus-4.7', effort: 'medium' },
        { id: 'choice-0006', model: 'github-copilot/claude-opus-4.7', effort: 'xhigh' },
      ]);
    });

    it('filters out unsupported efforts such as xhigh and max while keeping naturally effort-free models by default', () => {
      const models = [
        model('claude-haiku-4.5', { efforts: [], protocols: ['chat-completions'] }),
        model('gpt-5.3-codex', { efforts: ['low', 'medium', 'high', 'xhigh'], protocols: ['responses'] }),
        model('claude-opus-4.7', { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], protocols: ['responses'] }),
        model('xhigh-only', { efforts: ['xhigh', 'max'], protocols: ['responses'] }),
      ];
      const pool = buildRoutingCandidates({
        catalogue: catalogue(models),
        supportedEfforts: ['low', 'medium', 'high'],
      });
      const permuted = buildRoutingCandidates({
        catalogue: catalogue(models),
        supportedEfforts: ['high', 'low', 'medium'],
      });

      expect(pool).toEqual(permuted);
      expect(pool.choices).toEqual([
        { id: 'choice-0001', model: 'github-copilot/claude-haiku-4.5' },
        { id: 'choice-0002', model: 'github-copilot/claude-opus-4.7', effort: 'high' },
        { id: 'choice-0003', model: 'github-copilot/claude-opus-4.7', effort: 'low' },
        { id: 'choice-0004', model: 'github-copilot/claude-opus-4.7', effort: 'medium' },
        { id: 'choice-0005', model: 'github-copilot/gpt-5.3-codex', effort: 'high' },
        { id: 'choice-0006', model: 'github-copilot/gpt-5.3-codex', effort: 'low' },
        { id: 'choice-0007', model: 'github-copilot/gpt-5.3-codex', effort: 'medium' },
      ]);
    });

    it('excludes naturally effort-free models when allowNoEffort is false', () => {
      const models = [
        model('claude-haiku-4.5', { efforts: [], protocols: ['chat-completions'] }),
        model('gpt-5.3-codex', { efforts: ['low', 'medium', 'xhigh'], protocols: ['responses'] }),
      ];

      const withoutSupportedEfforts = buildRoutingCandidates({
        catalogue: catalogue(models),
        allowNoEffort: false,
      });
      expect(withoutSupportedEfforts.choices).toEqual([
        { id: 'choice-0001', model: 'github-copilot/gpt-5.3-codex', effort: 'low' },
        { id: 'choice-0002', model: 'github-copilot/gpt-5.3-codex', effort: 'medium' },
        { id: 'choice-0003', model: 'github-copilot/gpt-5.3-codex', effort: 'xhigh' },
      ]);

      const withSupportedEfforts = buildRoutingCandidates({
        catalogue: catalogue(models),
        supportedEfforts: ['low', 'medium', 'high'],
        allowNoEffort: false,
      });
      expect(withSupportedEfforts.choices).toEqual([
        { id: 'choice-0001', model: 'github-copilot/gpt-5.3-codex', effort: 'low' },
        { id: 'choice-0002', model: 'github-copilot/gpt-5.3-codex', effort: 'medium' },
      ]);
    });

    it('throws no_route when effort constraints exclude every model choice', () => {
      expect(() => buildRoutingCandidates({
        catalogue: catalogue([model('xhigh-only', { efforts: ['xhigh', 'max'], protocols: ['responses'] })]),
        supportedEfforts: ['low', 'medium', 'high'],
      })).toThrow(expect.objectContaining({ code: 'no_route', retryable: false }));

      expect(() => buildRoutingCandidates({
        catalogue: catalogue([model('claude-haiku-4.5', { efforts: [], protocols: ['chat-completions'] })]),
        allowNoEffort: false,
      })).toThrow(expect.objectContaining({ code: 'no_route', retryable: false }));
    });

    it('rejects invalid supportedEfforts and allowNoEffort values directly', () => {
      const snap = catalogue([model('gpt-5.3-codex', { efforts: ['low', 'medium'], protocols: ['responses'] })]);
      for (const supportedEfforts of [[], ['ultra'], ['low', 'low'], 'medium', null]) {
        expect(() => buildRoutingCandidates({ catalogue: snap, supportedEfforts }))
          .toThrow(expect.objectContaining({ code: 'routing_configuration_error' }));
      }
      for (const allowNoEffort of ['false', 0, null]) {
        expect(() => buildRoutingCandidates({ catalogue: snap, allowNoEffort }))
          .toThrow(expect.objectContaining({ code: 'routing_configuration_error' }));
      }
    });
  });

  it('deduplicates overlapping policy patterns, model identities, and efforts', () => {
    const pool = build([
      model('gpt-test', { efforts: ['low', 'low'] }), model('GPT-TEST'), model('gpt-test'),
    ], { allowedModels: ['*', 'copilot/*', 'github/*'] });
    expect(pool.choices).toEqual([{ id: 'choice-0001', model: 'github-copilot/gpt-test', effort: 'low' }]);
    expect(pool.byId['choice-0001'].wireModel).toBe('gpt-test');
  });

  it('freezes one copied snapshot while a later run can see catalogue changes', async () => {
    const metadata = [{
      id: 'gpt-test', supportedReasoningEfforts: ['low'], supportedEndpoints: ['/responses'],
      capabilities: { limits: { max_context_window_tokens: 128_000 } },
    }];
    const source = createRoutingCatalogue({
      getCopilotAdapter: () => ({
        name: 'copilot', isEnabled: () => true, getRoutingProviderIdentity: () => 'github-copilot',
      }),
      getDiscoveredModels: () => ['gpt-test'],
      getRuntimeModels: () => metadata,
    });
    const snapshot = await source.getSnapshot();
    const pool = buildRoutingCandidates({ catalogue: snapshot });
    metadata[0].supportedReasoningEfforts.push('high');
    metadata[0].capabilities.limits.max_context_window_tokens = 256_000;
    expect(pool.choices).toHaveLength(1);
    expect(pool.byId['choice-0001'].contextWindow).toBe(128_000);
    expect(buildRoutingCandidates({ catalogue: snapshot })).toEqual(pool);
    const later = buildRoutingCandidates({ catalogue: await source.getSnapshot() });
    expect(later.choices).toHaveLength(2);
    expect(later.byId['choice-0001'].contextWindow).toBe(256_000);
    expect(() => { pool.byId['choice-0001'].wireModel = 'changed'; }).toThrow(TypeError);
  });

  it('fails closed when policy removes a nonempty authoritative catalogue', () => {
    expect(() => build([model('gpt-test')], { allowedModels: ['copilot/*'], disallowedModels: ['github/*'] }))
      .toThrow(expect.objectContaining({ code: 'model_policy_violation', retryable: false }));
  });

  it('does not let another provider qualification admit a Copilot model', () => {
    expect(() => build([model('gpt-test')], { allowedModels: ['openai/*'] }))
      .toThrow(expect.objectContaining({ code: 'model_policy_violation' }));
  });

  it.each(['efforts', 'protocols'])('excludes a model with unknown %s without losing alternatives', field => {
    const pool = build([model('unknown', { [field]: undefined }), model('known', { efforts: [] })]);
    expect(pool.choices).toEqual([{ id: 'choice-0001', model: 'github-copilot/known' }]);
  });

  it('drops efforts outside the contract enum instead of failing the snapshot', () => {
    const pool = build([model('gpt-test', { efforts: ['future', 'low', 'LOW', null, 'low'] })]);
    expect(pool.choices).toEqual([{ id: 'choice-0001', model: 'github-copilot/gpt-test', effort: 'low' }]);
  });

  it('excludes a model whose every advertised effort is outside the contract enum', () => {
    const unknown = model('unknown', { efforts: ['future'] });
    expect(build([unknown, model('known', { efforts: [] })]).choices)
      .toEqual([{ id: 'choice-0001', model: 'github-copilot/known' }]);
    expect(() => build([unknown])).toThrow(expect.objectContaining({ code: 'no_route' }));
  });

  it('returns no route when no permitted model advertises a usable protocol', () => {
    expect(() => build([
      model('unknown', { protocols: [] }),
      model('wrong', { efforts: [], protocols: ['responses'] }),
      model('missing', { efforts: undefined }),
    ])).toThrow(expect.objectContaining({ code: 'no_route', retryable: false }));
  });

  it.each([
    undefined,
    { ...catalogue([model('gpt-test')]), provider: 'gemini' },
    { ...catalogue([model('gpt-test')]), configured: false },
    { ...catalogue([model('gpt-test')]), discovery: 'failed' },
    catalogue([]),
  ])('fails closed for unavailable provider or discovery: %j', snapshot => {
    expect(() => buildRoutingCandidates({ catalogue: snapshot }))
      .toThrow(expect.objectContaining({ code: 'provider_unavailable' }));
  });

  it.each([null, [], {}, { id: '' }, { id: 42 }])('rejects invalid catalogue records: %j', record => {
    expect(() => build([record])).toThrow(expect.objectContaining({ code: 'routing_configuration_error' }));
  });
});

describe('normalizePolicyList', () => {
  it.each([undefined, null, []])('treats an absent or empty policy as unrestricted: %j', value => {
    expect(normalizePolicyList(value, 'allowedModels')).toBeNull();
  });

  it('copies and trims raw policy patterns before filtering', () => {
    const raw = ['  copilot/gpt-*  '];
    expect(normalizePolicyList(raw, 'allowedModels')).toEqual(['copilot/gpt-*']);
    expect(raw).toEqual(['  copilot/gpt-*  ']);
    expect(build([model('gpt-test')], { allowedModels: [], disallowedModels: [] }).choices).toHaveLength(2);
  });

  it.each(['*', {}, [null], [3], [''], ['  '], ['${{ inputs.model }}']])('rejects invalid raw policies: %j', value => {
    for (const name of ['allowedModels', 'disallowedModels']) {
      expect(() => build([model('gpt-test')], { [name]: value }))
        .toThrow(expect.objectContaining({ code: 'routing_configuration_error' }));
    }
  });
});

describe('exact-ID native provider protocol enforcement', () => {
  it('excludes gpt-4o-transcribe from the native automatic candidate pool while preserving explicit lookup', async () => {
    expect(lookupModelEndpoints('gpt-4o-transcribe', 'openai')).toMatchObject({
      family: 'gpt-4o',
      endpoints: ['chat_completions', 'responses'],
    });
    const source = createRoutingCatalogue({
      getAdapter: provider => provider === 'openai'
        ? { name: 'openai', isEnabled: () => true, getTargetHost: () => 'api.openai.com' }
        : null,
      getDiscoveredModels: () => ['gpt-4o-transcribe', 'gpt-5.4'],
      getRuntimeModels: () => [{ id: 'gpt-4o-transcribe', supportedReasoningEfforts: [] }],
    });
    const snapshot = await source.getSnapshot({ provider: 'openai' });
    expect(snapshot.models.find(entry => entry.id === 'gpt-4o-transcribe').protocols).toBeUndefined();
    const pool = buildRoutingCandidates({ catalogue: snapshot });
    expect(pool.choices.every(choice => choice.model === 'openai/gpt-5.4')).toBe(true);
    // Even if a synthetic catalogue passes wildcard-derived protocols directly for a native provider,
    // buildRoutingCandidates enforces affirmative exact protocol evidence.
    expect(() => buildRoutingCandidates({
      catalogue: catalogue([
        model('gpt-4o-transcribe', { efforts: [], protocols: ['chat-completions', 'responses'] }),
      ], 'openai'),
    })).toThrow(expect.objectContaining({ code: 'no_route' }));
  });

  it('rejects routingPatterns-only models and admits only exact endpoints on mixed exact-plus-wildcard models', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-native-exact-pool-'));
    const mappingPath = path.join(dir, 'mapping.json');
    fs.writeFileSync(mappingPath, JSON.stringify({
      lastUpdated: '2026-11-27T00:00:00Z',
      providers: {
        openai: {
          endpoints: {
            chat_completions: { path: '/v1/chat/completions' },
            responses: { path: '/v1/responses' },
          },
          models: [{
            family: 'gpt-5.4',
            patterns: ['gpt-5.4*'],
            routingPatterns: ['gpt-5.4-routing-only', 'gpt-5.4-chat-only'],
            endpoints: ['chat_completions', 'responses'],
            routing: {
              reasoningEfforts: ['low', 'medium'],
              contextWindowTokens: 1_050_000,
            },
          }],
          modelProtocols: {
            'gpt-5.4-chat-only': [
              { protocol: 'chat_completions', support: { state: 'supported' } },
            ],
          },
        },
      },
    }));
    const prevEnv = process.env.AWF_MODEL_API_MAPPING_PATH;
    process.env.AWF_MODEL_API_MAPPING_PATH = mappingPath;
    try {
      jest.isolateModules(() => {
        const { normalizeModel } = require('./routing-catalogue');
        const { buildRoutingCandidates: buildIsolated, getModelRoutingChoices } = require('./routing-candidates');
        const { lookupModelEndpoints: lookupIsolated } = require('./model-api-mapping');

        // routingPatterns without exact protocol fact admits zero endpoints for automatic selection.
        const routingOnly = normalizeModel('gpt-5.4-routing-only', undefined, 'openai');
        expect(routingOnly.protocols).toBeUndefined();
        expect(getModelRoutingChoices(routingOnly, 'openai')).toEqual([]);
        expect(() => buildIsolated({
          catalogue: { provider: 'openai', configured: true, discovery: 'complete', models: [routingOnly] },
        })).toThrow(expect.objectContaining({ code: 'no_route' }));

        // Mixed exact + wildcard: admits ONLY exact chat-completions, never wildcard-derived responses.
        const chatOnly = normalizeModel('gpt-5.4-chat-only', undefined, 'openai');
        expect(chatOnly.protocols).toEqual(['chat-completions']);
        const pool = buildIsolated({
          catalogue: { provider: 'openai', configured: true, discovery: 'complete', models: [chatOnly] },
        });
        expect(pool.choices.map(choice => choice.model)).toEqual([
          'openai/gpt-5.4-chat-only',
          'openai/gpt-5.4-chat-only',
        ]);
        expect(Object.values(pool.byId).every(entry => entry.protocol === 'chat-completions')).toBe(true);
        expect(() => buildIsolated({
          catalogue: { provider: 'openai', configured: true, discovery: 'complete', models: [chatOnly] },
          endpoints: ['/responses'],
        })).toThrow(expect.objectContaining({ code: 'no_route' }));

        // Direct synthetic catalogue with unverified responses protocol is also narrowed to exact chat-completions.
        const syntheticPool = buildIsolated({
          catalogue: {
            provider: 'openai',
            configured: true,
            discovery: 'complete',
            models: [{ id: 'gpt-5.4-chat-only', efforts: ['medium'], protocols: ['chat-completions', 'responses'] }],
          },
        });
        expect(Object.values(syntheticPool.byId).map(entry => entry.protocol)).toEqual(['chat-completions']);

        // Explicit model lookup keeps family wildcard behavior for both models.
        expect(lookupIsolated('gpt-5.4-routing-only', 'openai').endpoints)
          .toEqual(['chat_completions', 'responses']);
        expect(lookupIsolated('gpt-5.4-chat-only', 'openai').endpoints)
          .toEqual(['chat_completions', 'responses']);
      });
    } finally {
      if (prevEnv === undefined) delete process.env.AWF_MODEL_API_MAPPING_PATH;
      else process.env.AWF_MODEL_API_MAPPING_PATH = prevEnv;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('follows declared exact protocol facts for Anthropic exact IDs claude-haiku-4-5-20251001 and claude-mythos-preview', async () => {
    const ids = ['claude-haiku-4-5-20251001', 'claude-mythos-preview'];
    const source = createRoutingCatalogue({
      getAdapter: provider => provider === 'anthropic'
        ? { name: 'anthropic', isEnabled: () => true, getTargetHost: () => 'api.anthropic.com' }
        : null,
      getDiscoveredModels: () => ids,
      getRuntimeModels: () => [{ id: 'claude-haiku-4-5-20251001', supportedReasoningEfforts: [] }],
    });
    const snapshot = await source.getSnapshot({ provider: 'anthropic' });
    const supportedIds = ids.filter(id => lookupExactModelEndpoints(id, 'anthropic')?.endpoints.includes('messages'));
    if (supportedIds.length === 0) {
      expect(() => buildRoutingCandidates({ catalogue: snapshot }))
        .toThrow(expect.objectContaining({ code: 'no_route' }));
      return;
    }
    const pool = buildRoutingCandidates({ catalogue: snapshot });
    for (const id of ids) {
      const choices = pool.choices.filter(choice => choice.model === `anthropic/${id}`);
      if (supportedIds.includes(id)) expect(choices.length).toBeGreaterThan(0);
      else expect(choices).toHaveLength(0);
    }
    expect(Object.values(pool.byId).every(entry => entry.protocol === 'messages')).toBe(true);
  });
});
