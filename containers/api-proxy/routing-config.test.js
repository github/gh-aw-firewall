'use strict';

const { parseRoutingConfig } = require('./routing-config');

describe('routing configuration', () => {
  it('keeps an absent value disabled', () => {
    expect(parseRoutingConfig(undefined)).toBeNull();
  });

  it('returns a closed immutable copy', () => {
    const input = {
      objective: { goal: 'cost', mode: 'robust' },
      task: { conversationFile: '/tmp/gh-aw/conversation.json' },
    };

    const result = parseRoutingConfig(JSON.stringify(input));

    expect(result).toEqual({ ...input, provider: 'copilot' });
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.objective)).toBe(true);
    expect(Object.isFrozen(result.task)).toBe(true);

    const failures = [
      [null, 'AWF_ROUTING_CONFIG must contain JSON'],
      ['', 'AWF_ROUTING_CONFIG must contain JSON'],
      ['{', 'AWF_ROUTING_CONFIG must contain valid JSON'],
      ['[]', 'routing must be an object'],
      [JSON.stringify({ objective: input.objective, task: input.task, extra: true }),
        'routing.extra is not supported'],
      [JSON.stringify({ task: input.task }), 'routing.objective is required'],
      [JSON.stringify({ objective: null, task: input.task }), 'routing.objective must be an object'],
      [JSON.stringify({ objective: { ...input.objective, extra: true }, task: input.task }),
        'routing.objective.extra is not supported'],
      [JSON.stringify({ objective: { goal: input.objective.goal }, task: input.task }),
        'routing.objective.mode is required'],
      [JSON.stringify({ objective: input.objective }), 'routing.task is required'],
      [JSON.stringify({ objective: input.objective, task: [] }), 'routing.task must be an object'],
      [JSON.stringify({ objective: input.objective, task: { ...input.task, extra: true } }),
        'routing.task.extra is not supported'],
      [JSON.stringify({ objective: input.objective, task: {} }),
        'routing.task.conversationFile is required'],
      [JSON.stringify({ objective: { ...input.objective, goal: 'quality' }, task: input.task }),
        'routing.objective.goal is not supported'],
      [JSON.stringify({ objective: { ...input.objective, mode: 'fast' }, task: input.task }),
        'routing.objective.mode is not supported'],
      [JSON.stringify({ objective: input.objective, task: { conversationFile: ' ' } }),
        'routing.task.conversationFile must be a nonblank string'],
    ];

    for (const [raw, message] of failures) {
      expect(() => parseRoutingConfig(raw)).toThrow(message);
    }
  });

  it.each(['auto', 'economy', 'balanced', 'robust'])('preserves cost/%s and rejects cost-speed without aliasing', mode => {
    const input = {
      objective: { goal: 'cost', mode },
      task: { conversationFile: '/tmp/gh-aw/conversation.json' },
    };

    expect(parseRoutingConfig(JSON.stringify(input)).objective).toEqual(input.objective);
    expect(() => parseRoutingConfig(JSON.stringify({
      ...input,
      objective: { goal: 'cost-speed', mode },
    }))).toThrow('routing.objective.goal is not supported');
  });

  it('preserves a distinct non-empty candidate list', () => {
    const input = {
      candidateModels: ['  github-copilot/gpt-5*  '],
      objective: { goal: 'cost', mode: 'balanced' },
      task: { conversationFile: '/tmp/gh-aw/conversation.json' },
    };

    const result = parseRoutingConfig(JSON.stringify(input));

    expect(result.candidateModels).toEqual(['github-copilot/gpt-5*']);
    expect(Object.isFrozen(result.candidateModels)).toBe(true);
    expect(() => parseRoutingConfig(JSON.stringify({ ...input, candidateModels: [] })))
      .toThrow('routing.candidateModels must be a non-empty array');
    expect(() => parseRoutingConfig(JSON.stringify({ ...input, candidateModels: ['${{ inputs.model }}'] })))
      .toThrow('routing.candidateModels[0] must be a literal model pattern');
  });

  it('defaults to Copilot and permits only provider-scoped routing slots', () => {
    const base = {
      objective: { goal: 'cost', mode: 'balanced' },
      task: { conversationFile: '/tmp/conversation.json' },
    };
    expect(parseRoutingConfig(JSON.stringify(base)).provider).toBe('copilot');
    for (const provider of ['copilot', 'openai', 'anthropic']) {
      expect(parseRoutingConfig(JSON.stringify({ ...base, provider })).provider).toBe(provider);
    }
    expect(() => parseRoutingConfig(JSON.stringify({ ...base, provider: 'gemini' })))
      .toThrow('routing.provider is not supported');
    expect(() => parseRoutingConfig(JSON.stringify({ ...base, provider: null })))
      .toThrow('routing.provider is not supported');
  });

  it('accepts an adaptive summary path and rejects a blank one', () => {
    const base = { objective: { goal: 'cost', mode: 'balanced' }, task: { conversationFile: '/private/task' } };
    const parse = fields => parseRoutingConfig(JSON.stringify({ ...base, ...fields }));
    expect(parse({ adaptiveSummaryFile: '/run/awf-routing/input/adaptive-summary.json' }).adaptiveSummaryFile)
      .toBe('/run/awf-routing/input/adaptive-summary.json');
    expect(parse({})).not.toHaveProperty('adaptiveSummaryFile');
    for (const adaptiveSummaryFile of ['', ' ', 3, null]) {
      expect(() => parse({ adaptiveSummaryFile })).toThrow('routing.adaptiveSummaryFile must be a nonblank string');
    }
  });

  it('accepts an explicit bounded integer topK without enabling a manual model override', () => {
    const base = { objective: { goal: 'cost', mode: 'balanced' }, task: { conversationFile: '/private/task' } };
    const parse = fields => parseRoutingConfig(JSON.stringify({ ...base, ...fields }));
    expect(parse({})).not.toHaveProperty('topK');
    expect(() => parse({ topK: 3, excludedModels: ['openai/model-a'] })).toThrow('routing.excludedModels is not supported');
    for (const topK of [1, 3, 32]) {
      expect(parse({ topK }).topK).toBe(topK);
    }
    for (const topK of [0, -1, 33, 1.5, '3', null, true]) {
      expect(() => parse({ topK })).toThrow('routing.topK');
    }
  });

  it('accepts an optional unique list of canonical engine endpoints and rejects invalid values', () => {
    const base = { objective: { goal: 'cost', mode: 'balanced' }, task: { conversationFile: '/private/task' } };
    const parse = fields => parseRoutingConfig(JSON.stringify({ ...base, ...fields }));
    expect(parse({})).not.toHaveProperty('endpoints');

    for (const endpoints of [
      ['/responses'],
      ['/v1/messages'],
      ['/responses', '/chat/completions'],
      ['/v1/messages', '/responses', '/chat/completions'],
    ]) {
      const parsed = parse({ endpoints });
      expect(parsed.endpoints).toEqual(endpoints);
      expect(Object.isFrozen(parsed.endpoints)).toBe(true);
    }

    for (const endpoints of [[], null, '/responses', {}]) {
      expect(() => parse({ endpoints })).toThrow('routing.endpoints must be a non-empty array');
    }
    for (const endpoints of [
      ['/v1/decisions'],
      ['responses'],
      [' /responses '],
      ['/RESPONSES'],
      [123],
      [null],
    ]) {
      expect(() => parse({ endpoints })).toThrow('routing.endpoints[0] must be one of');
    }
    expect(() => parse({ endpoints: ['/responses', '/responses'] }))
      .toThrow('routing.endpoints must not contain duplicates');
  });

  it('accepts optional supportedEfforts and allowNoEffort and rejects invalid values', () => {
    const base = { objective: { goal: 'cost', mode: 'balanced' }, task: { conversationFile: '/private/task' } };
    const parse = fields => parseRoutingConfig(JSON.stringify({ ...base, ...fields }));
    expect(parse({})).not.toHaveProperty('supportedEfforts');
    expect(parse({})).not.toHaveProperty('allowNoEffort');

    for (const supportedEfforts of [
      ['low', 'medium', 'high'],
      ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
      ['medium'],
    ]) {
      const parsed = parse({ supportedEfforts });
      expect(parsed.supportedEfforts).toEqual(supportedEfforts);
      expect(Object.isFrozen(parsed.supportedEfforts)).toBe(true);
    }

    expect(parse({ allowNoEffort: true }).allowNoEffort).toBe(true);
    expect(parse({ allowNoEffort: false }).allowNoEffort).toBe(false);

    for (const supportedEfforts of [[], null, 'medium', {}]) {
      expect(() => parse({ supportedEfforts })).toThrow('routing.supportedEfforts must be a non-empty array');
    }
    for (const supportedEfforts of [
      ['ultra'],
      ['LOW'],
      [' low '],
      [123],
      [null],
    ]) {
      expect(() => parse({ supportedEfforts })).toThrow('routing.supportedEfforts[0] must be one of');
    }
    expect(() => parse({ supportedEfforts: ['medium', 'medium'] }))
      .toThrow('routing.supportedEfforts must not contain duplicates');

    for (const allowNoEffort of ['true', 'false', 1, 0, null, []]) {
      expect(() => parse({ allowNoEffort })).toThrow('routing.allowNoEffort must be a boolean');
    }
  });

  it('accepts subagentsFile alone or combined with task and rejects main-only keys without task', () => {
    const subagentsFile = '/run/awf-routing/input/subagents.json';
    const subagentOnly = parseRoutingConfig(JSON.stringify({ subagentsFile }));
    expect(subagentOnly).toEqual({ subagentsFile });
    expect(subagentOnly).not.toHaveProperty('provider');
    expect(subagentOnly).not.toHaveProperty('task');
    expect(Object.isFrozen(subagentOnly)).toBe(true);

    const combined = parseRoutingConfig(JSON.stringify({
      objective: { goal: 'cost', mode: 'balanced' },
      task: { conversationFile: '/run/awf-routing/input/conversation.json' },
      subagentsFile,
    }));
    expect(combined).toEqual({
      provider: 'copilot',
      objective: { goal: 'cost', mode: 'balanced' },
      task: { conversationFile: '/run/awf-routing/input/conversation.json' },
      subagentsFile,
    });

    expect(() => parseRoutingConfig(JSON.stringify({})))
      .toThrow('routing.task or routing.subagentsFile is required');
    for (const bad of ['', ' ', null, 42]) {
      expect(() => parseRoutingConfig(JSON.stringify({ subagentsFile: bad })))
        .toThrow('routing.subagentsFile must be a nonblank string');
    }
    for (const [key, value] of [
      ['provider', 'openai'],
      ['candidateModels', ['gpt-5']],
      ['endpoints', ['/responses']],
      ['supportedEfforts', ['medium']],
      ['allowNoEffort', false],
      ['topK', 2],
      ['adaptiveSummaryFile', '/run/awf-routing/input/adaptive-summary.json'],
    ]) {
      expect(() => parseRoutingConfig(JSON.stringify({ subagentsFile, [key]: value })))
        .toThrow(`routing.${key} requires routing.task`);
    }
  });
});
