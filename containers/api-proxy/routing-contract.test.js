'use strict';

const {
  MAX_PLANNING_REQUEST_BYTES,
  MAX_SUBAGENT_ROLES,
  assertPlanningRequestSize,
  getSerializedByteLength,
  isValidSubagentRole,
  toRouteCandidates,
  validateCapabilities,
  validateClassifierOutput,
  validateClassifyResponse,
  validateConversation,
  validateRouteResponse,
  validateSubagents,
} = require('./routing-contract');
const { corpusCase, corpusCases } = require('./fixtures/routing-corpus');

const offeredChoices = [
  { id: 'fast', model: 'github-copilot/router-fast' },
  {
    id: 'reasoning-medium',
    model: 'github-copilot/router-reasoning',
    effort: 'medium',
  },
];

const HAIKU_REPLY = '{"labels":{"task_type":"analyze","scope":"local","task_complexity":"unknown"},"mode":"economy"}';

describe('routing contracts', () => {
  it('accepts a classifier reply wrapped in a code fence labelled json', () => {
    expect(validateClassifierOutput(`\`\`\`json\n${HAIKU_REPLY}\n\`\`\``))
      .toEqual(JSON.parse(HAIKU_REPLY));
  });

  it('accepts a classifier reply wrapped in an unlabelled code fence', () => {
    expect(validateClassifierOutput(`\`\`\`\n${HAIKU_REPLY}\n\`\`\``))
      .toEqual(JSON.parse(HAIKU_REPLY));
  });

  it('accepts surrounding whitespace and CRLF in a fenced classifier reply', () => {
    expect(validateClassifierOutput(Buffer.from(` \t\r\n\`\`\`json\r\n${HAIKU_REPLY}\r\n\`\`\`\r\n `)))
      .toEqual(JSON.parse(HAIKU_REPLY));
  });

  it.each([
    `Here is the classification:\n\`\`\`json\n${HAIKU_REPLY}\n\`\`\``,
    `\`\`\`json\n${HAIKU_REPLY}\n\`\`\`\nDone.`,
  ])('rejects text before or after a fenced classifier reply: %s', reply => {
    expect(validateClassifierOutput(reply)).toBeNull();
  });

  it('rejects a classifier reply that contains two code fences', () => {
    const fenced = `\`\`\`json\n${HAIKU_REPLY}\n\`\`\``;
    expect(validateClassifierOutput(`${fenced}\n${fenced}`)).toBeNull();
  });

  it('rejects a fenced classifier reply with a label other than json', () => {
    expect(validateClassifierOutput(`\`\`\`javascript\n${HAIKU_REPLY}\n\`\`\``)).toBeNull();
  });

  it('rejects a fenced classifier reply that fails the schema', () => {
    const invalid = {
      labels: { task_type: 'analyze', scope: 'local', task_complexity: 'unknown', mode: 'economy' },
    };
    expect(validateClassifierOutput(`\`\`\`json\n${JSON.stringify(invalid)}\n\`\`\``)).toBeNull();
  });

  it('accepts the review task type and rejects the retired explain task type', () => {
    const reply = taskType => JSON.stringify({
      labels: { task_type: taskType, scope: 'local', task_complexity: 'unknown' },
      mode: 'economy',
    });
    expect(validateClassifierOutput(reply('review'))).toEqual(JSON.parse(reply('review')));
    expect(validateClassifierOutput(reply('explain'))).toBeNull();
  });

  it('rejects malformed JSON inside a fenced classifier reply', () => {
    expect(validateClassifierOutput('```json\n{\n```')).toBeNull();
  });

  it('accepts an unfenced valid classifier reply unchanged', () => {
    expect(validateClassifierOutput(HAIKU_REPLY)).toEqual(JSON.parse(HAIKU_REPLY));
    expect(validateClassifierOutput(Buffer.from(HAIKU_REPLY))).toEqual(JSON.parse(HAIKU_REPLY));
  });

  it('accepts reviewed capability, classifier-plan, and route shapes', () => {
    const successfulPlanningRecords = corpusCases.filter(testCase =>
      testCase.status === 200 && ['/capabilities', '/classify', '/route'].includes(testCase.path),
    );

    for (const testCase of successfulPlanningRecords) {
      if (testCase.path === '/capabilities') {
        expect(validateCapabilities(
          testCase.response,
          { goal: 'cost', mode: 'auto' },
          { name: 'gh-aw-router', version: '0.4.1' },
        )).toBe(testCase.response);
      } else if (testCase.path === '/classify') {
        expect(validateClassifyResponse(testCase.response, testCase.request.models))
          .toBe(testCase.response);
      } else {
        expect(validateRouteResponse(testCase.response, testCase.request.models))
          .toBe(testCase.response);
      }
    }
  });

  it('requires all fixed profiles for auto and only the exact fixed profile otherwise', () => {
    const capabilities = corpusCase('capabilities').response;
    const withoutRobustCost = {
      ...capabilities,
      routing_profiles: capabilities.routing_profiles.filter(profile =>
        !(profile.goal === 'cost' && profile.mode === 'robust'),
      ),
    };

    expect(() => validateCapabilities(
      withoutRobustCost,
      { goal: 'cost', mode: 'auto' },
    )).toThrow('The router does not provide every required routing profile');
    expect(validateCapabilities(
      withoutRobustCost,
      { goal: 'cost', mode: 'balanced' },
    )).toBe(withoutRobustCost);
  });

  it('rejects extra capability fields and mismatched artifact metadata', () => {
    const capabilities = corpusCase('capabilities').response;

    expect(() => validateCapabilities(
      { ...capabilities, extra: true },
      { goal: 'cost', mode: 'balanced' },
    )).toThrow('The router capabilities response is invalid');
    expect(() => validateCapabilities(
      capabilities,
      { goal: 'cost', mode: 'balanced' },
      { name: 'different-router' },
    )).toThrow('The router service identity does not match the tested artifact');
    expect(() => validateCapabilities(
      capabilities,
      { goal: 'cost', mode: 'balanced' },
      { version: '9.9.9' },
    )).toThrow('The router version does not match the tested artifact');
  });

  it('requires a valid conversation with authored nonblank user text', () => {
    const conversation = [
      { role: 'system', parts: [{ text: 'System context' }] },
      { role: 'user', parts: [{ text: 'Proceed.' }] },
      {
        role: 'assistant',
        parts: [
          { tool_call: { id: 'call-1', name: 'read', input: { path: 'README.md' } } },
          { tool_result: { id: 'call-1', text: 'result', ok: true } },
        ],
      },
    ];

    expect(validateConversation(conversation)).toBe(conversation);
    expect(() => validateConversation([
      { role: 'user', parts: [{ text: ' ' }] },
    ])).toThrow('The routing conversation must contain a nonblank user message');
    expect(() => validateConversation([
      { role: 'user', parts: [{ text: 'Proceed.' }], extra: true },
    ])).toThrow('The routing conversation does not match the router contract');
  });

  it('rejects empty, duplicate, non-offered, and effort-mismatched planner choices', () => {
    expect(() => validateRouteResponse({ ranked_choices: [] }, offeredChoices))
      .toThrow('The router route response is invalid');
    expect(() => validateRouteResponse(
      { ranked_choices: [offeredChoices[0], offeredChoices[0]] },
      offeredChoices,
    )).toThrow('The router route response returned a duplicate choice');
    expect(() => validateClassifyResponse({
      system_prompt: 'Classify',
      prompt: 'Prompt',
      ranked_choices: [{ id: 'other', model: 'github-copilot/router-other' }],
    }, offeredChoices)).toThrow('The router classifier plan returned a choice that was not offered');
    expect(() => validateRouteResponse({
      ranked_choices: [{
        id: 'reasoning-medium',
        model: 'github-copilot/router-reasoning',
        effort: null,
      }],
    }, offeredChoices)).toThrow('The router route response returned a choice that was not offered');
  });

  it('rejects top-level extra fields in classifier plans and route responses', () => {
    expect(() => validateClassifyResponse({
      system_prompt: 'Classify',
      prompt: 'Prompt',
      ranked_choices: [offeredChoices[0]],
      extra: true,
    }, offeredChoices)).toThrow('The router classifier plan is invalid');
    expect(() => validateRouteResponse({
      ranked_choices: [offeredChoices[0]],
      extra: true,
    }, offeredChoices)).toThrow('The router route response is invalid');
  });

  it('adds trusted context metadata only to route candidates', () => {
    const pool = {
      choices: offeredChoices,
      byId: {
        fast: { contextWindow: 32_000, secret: 'not-forwarded' },
        'reasoning-medium': { contextWindow: undefined, secret: 'not-forwarded' },
      },
    };

    expect(toRouteCandidates(pool)).toEqual([
      { ...offeredChoices[0], context_window: 32_000 },
      offeredChoices[1],
    ]);
  });

  it('allows the exact UTF-8 limit and rejects one byte beyond it', () => {
    const exact = 'é'.repeat((MAX_PLANNING_REQUEST_BYTES - 2) / 2);
    const oneByteOver = `${exact}x`;

    expect(getSerializedByteLength(exact)).toBe(MAX_PLANNING_REQUEST_BYTES);
    expect(() => assertPlanningRequestSize(exact)).not.toThrow();
    expect(getSerializedByteLength(oneByteOver)).toBe(MAX_PLANNING_REQUEST_BYTES + 1);
    expect(() => assertPlanningRequestSize(oneByteOver))
      .toThrow('The serialized routing request exceeds 1048576 bytes');
  });

  it('loads the recorded router corpus', () => {
    expect(corpusCases).toHaveLength(10);
    expect(corpusCase('health')).toMatchObject({ path: '/healthz', status: 204 });
    expect(() => corpusCase('not-recorded')).toThrow('Router corpus case is missing');

    expect(validateClassifierOutput(JSON.stringify({
      labels: { task_type: 'implement', scope: 'multi_file', task_complexity: 'medium' },
      mode: 'balanced',
    }))).toEqual({
      labels: { task_type: 'implement', scope: 'multi_file', task_complexity: 'medium' },
      mode: 'balanced',
    });
    expect(validateClassifierOutput('{')).toBeNull();
    expect(validateClassifierOutput(JSON.stringify({
      labels: { task_type: 'implement', scope: 'multi_file', task_complexity: 'medium' },
      mode: 'balanced',
      extra: true,
    }))).toBeNull();
  });

  it.each(['auto', 'economy', 'balanced', 'robust'])('accepts the recorded capabilities for cost/%s', mode => {
    expect(validateCapabilities(
      corpusCase('capabilities').response,
      { goal: 'cost', mode },
    )).toBe(corpusCase('capabilities').response);
  });

  it('rejects capabilities advertising the retired cost-speed goal', () => {
    const capabilities = corpusCase('capabilities').response;
    expect(() => validateCapabilities({
      ...capabilities,
      routing_profiles: [
        ...capabilities.routing_profiles,
        { goal: 'cost-speed', mode: 'balanced' },
      ],
    }, { goal: 'cost', mode: 'auto' }))
      .toThrow('The router capabilities response is invalid');
  });

  it('validates sub-agent payloads with explicit providers, role bounds, and reserved main exclusion', () => {
    const conversation = [{ role: 'user', parts: [{ text: 'Classify failure logs.' }] }];
    const valid = validateSubagents({
      'failure-classifier': { provider: 'copilot', conversation },
      'codex.helper_1': { provider: 'openai', conversation },
      'claude:review/v1': { provider: 'anthropic', conversation },
    });
    expect(Object.getPrototypeOf(valid)).toBeNull();
    expect(valid['failure-classifier']).toEqual({ provider: 'copilot', conversation });

    expect(isValidSubagentRole('failure-classifier')).toBe(true);
    for (const invalidRole of ['', 'main', 'MAIN', 'bad role', 'a'.repeat(129), null, 42]) {
      expect(isValidSubagentRole(invalidRole)).toBe(false);
    }

    expect(() => validateSubagents(null)).toThrow('must be an object');
    expect(() => validateSubagents([])).toThrow('must be an object');
    expect(() => validateSubagents({})).toThrow(`between 1 and ${MAX_SUBAGENT_ROLES}`);
    const seventeen = Object.fromEntries(
      Array.from({ length: MAX_SUBAGENT_ROLES + 1 }, (_, i) => [`role-${i}`, { provider: 'copilot', conversation }]),
    );
    expect(() => validateSubagents(seventeen)).toThrow(`between 1 and ${MAX_SUBAGENT_ROLES}`);
    expect(() => validateSubagents({ main: { provider: 'copilot', conversation } })).toThrow('invalid role name');
    expect(() => validateSubagents({ Main: { provider: 'copilot', conversation } })).toThrow('invalid role name');
    expect(() => validateSubagents({ helper: { conversation } })).toThrow('only provider and conversation');
    expect(() => validateSubagents({ helper: { provider: 'copilot', conversation, extra: true } }))
      .toThrow('only provider and conversation');
    expect(() => validateSubagents({ helper: { provider: 'gemini', conversation } }))
      .toThrow('supported provider');
    expect(() => validateSubagents({ helper: { provider: 'copilot', conversation: [] } }))
      .toThrow('nonblank user message');
  });
});
