'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  CLASSIFIER_ATTEMPT_TIMEOUT_MS, CLASSIFIER_MAX_ATTEMPTS, PURPOSE, ROUTER_PHASE_RESERVE_MS,
  computeRouterDeadline, runClassifierAttempts,
} = require('./routing-classifier-attempts');
const { ANTHROPIC_REJECTION_EVENTS } = require('./routing-classifier');
const { buildRoutingCandidates } = require('./routing-candidates');
const { createSystemClock } = require('./routing-planner');
const { createRoutingProviderExecutor } = require('./routing-provider-executor');

const VALID_CLASSIFICATION = {
  labels: { task_type: 'fix', scope: 'local', task_complexity: 'easy' },
  mode: 'economy',
};

describe('routing classifier budgets', () => {
  it('preserves controller exports', () => {
    expect(require('./routing-controller')).toMatchObject({
      CLASSIFIER_ATTEMPT_TIMEOUT_MS, CLASSIFIER_MAX_ATTEMPTS, PURPOSE, ROUTER_PHASE_RESERVE_MS,
      ROUTING_BOOTSTRAP_TIMEOUT_MS: 90_000,
    });
  });

  it.each([
    [90_000, 85_000], [20_000, 15_000], [8_000, 6_000], [7, 6],
    [4, 3], [3, 2], [2, 1], [1, 1], [0, 0], [-1, -1],
  ])('reserves fallback time with %s ms remaining', (remaining, expected) => {
    expect(computeRouterDeadline(100, 100 + remaining)).toBe(100 + expected);
  });

  it('skips capacity exclusions without spending attempts and enforces a supplied retry budget', async () => {
    const pool = buildRoutingCandidates({ catalogue: {
      provider: 'copilot', configured: true, discovery: 'complete',
      models: ['0-tiny', 'a-test', 'b-test', 'c-test'].map(id => ({
        id, efforts: ['low'], protocols: ['responses'], contextWindow: id === '0-tiny' ? 8 : 128_000,
      })),
    } });
    const executor = { execute: jest.fn(async () => ({ statusCode: 503 })) };
    const onAttempt = jest.fn();
    const result = await runClassifierAttempts({
      classifierPlan: { system_prompt: 'classify', prompt: 'task', ranked_choices: pool.choices },
      pool, executor, observer: { record: jest.fn() }, eligibilityRequest: {},
      clock: createSystemClock(), deadline: Date.now() + 90_000,
      attemptTimeoutMs: CLASSIFIER_ATTEMPT_TIMEOUT_MS, maxAttempts: 1, purpose: PURPOSE, onAttempt,
    });
    expect(result).toEqual({
      classification: null, successfulClassifier: null,
      degradedReason: 'classifier_attempts_exhausted', actualAttempts: 1,
    });
    expect(onAttempt.mock.calls).toEqual([[1]]);
    expect(executor.execute).toHaveBeenCalledTimes(1);
    expect(executor.execute.mock.calls[0][0].body.model).toBe('a-test');
  });
});

describe('native Anthropic classifier rejection diagnostics', () => {
  let directory;
  let stdoutSpy;
  let savedLogDir;

  beforeEach(() => {
    savedLogDir = process.env.AWF_TOKEN_LOG_DIR;
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-anthropic-diag-'));
    process.env.AWF_TOKEN_LOG_DIR = directory;
    stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (savedLogDir === undefined) delete process.env.AWF_TOKEN_LOG_DIR;
    else process.env.AWF_TOKEN_LOG_DIR = savedLogDir;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  function buildPool(provider, models) {
    return buildRoutingCandidates({
      catalogue: { provider, configured: true, discovery: 'complete', models },
    });
  }

  function readProxyEvents() {
    const file = path.join(directory, 'proxy-events.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  }

  function rankByModel(pool, modelOrder) {
    return modelOrder.map(model => pool.choices.find(choice => choice.model === model));
  }

  function runWith(pool, execute, overrides = {}) {
    const rankedChoices = overrides.rankedChoices || pool.choices;
    return runClassifierAttempts({
      classifierPlan: {
        system_prompt: 'PRIVATE_SYSTEM_PROMPT',
        prompt: 'PRIVATE_USER_PROMPT',
        ranked_choices: rankedChoices,
      },
      pool,
      executor: { execute },
      observer: { record: jest.fn() },
      eligibilityRequest: {},
      clock: createSystemClock(),
      deadline: Date.now() + 90_000,
      attemptTimeoutMs: CLASSIFIER_ATTEMPT_TIMEOUT_MS,
      maxAttempts: CLASSIFIER_MAX_ATTEMPTS,
      purpose: PURPOSE,
      ...overrides,
    });
  }

  it.each([
    [
      'thinking-only at max_tokens',
      Buffer.from(JSON.stringify({
        content: [{ type: 'thinking', thinking: 'PRIVATE_REASONING_TEXT' }],
        stop_reason: 'max_tokens',
        usage: { input_tokens: 2540, output_tokens: 2048 },
      })),
      ANTHROPIC_REJECTION_EVENTS.missing_text.max_tokens,
    ],
    [
      'thinking-only with missing stop_reason at 2048 tokens',
      Buffer.from(JSON.stringify({
        content: [{ type: 'thinking', thinking: 'PRIVATE_REASONING_TEXT' }],
        usage: { input_tokens: 2540, output_tokens: 2048 },
      })),
      ANTHROPIC_REJECTION_EVENTS.missing_text.unknown,
    ],
    [
      'truncated JSON at max_tokens',
      Buffer.from(JSON.stringify({
        content: [{ type: 'text', text: '{"labels":{"task_type":"PRIVATE_BODY' }],
        stop_reason: 'max_tokens',
      })),
      ANTHROPIC_REJECTION_EVENTS.malformed_json.max_tokens,
    ],
    [
      'multiple text blocks at end_turn',
      Buffer.from(JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify(VALID_CLASSIFICATION) }, { type: 'text', text: 'PRIVATE_EXTRA' }],
        stop_reason: 'end_turn',
      })),
      ANTHROPIC_REJECTION_EVENTS.ambiguous_text.other,
    ],
    [
      'schema rejection with arbitrary provider stop_reason',
      Buffer.from(JSON.stringify({
        content: [{ type: 'text', text: '{"labels":{"task_type":"PRIVATE_LABEL","scope":"local","task_complexity":"easy"},"mode":"economy"}' }],
        stop_reason: 'PRIVATE_STOP_REASON',
      })),
      ANTHROPIC_REJECTION_EVENTS.schema_rejected.unknown,
    ],
  ])('emits protected request-tied diagnostics for %s without retrying or logging contents', async (_label, body, expectedEvent) => {
    const pool = buildPool('anthropic', [
      { id: 'claude-sonnet-5', efforts: ['max'], protocols: ['messages'], contextWindow: 1_000_000 },
      { id: 'claude-opus-5-5', efforts: ['medium'], protocols: ['messages'], contextWindow: 1_000_000 },
    ]);
    const execute = jest.fn(async () => ({
      statusCode: 200,
      headers: { 'x-request-id': 'req-anth-1' },
      body,
    }));

    const result = await runWith(pool, execute, {
      rankedChoices: rankByModel(pool, ['anthropic/claude-sonnet-5', 'anthropic/claude-opus-5-5']),
    });

    expect(result).toEqual({
      classification: null,
      successfulClassifier: null,
      degradedReason: 'invalid_classifier_output',
      actualAttempts: 1,
    });
    expect(execute).toHaveBeenCalledTimes(1);

    const events = readProxyEvents();
    expect(events).toEqual([{
      timestamp: expect.any(String),
      event: expectedEvent,
      level: 'warn',
      status: 200,
      request_id: 'req-anth-1',
      provider: 'anthropic',
      model: 'anthropic/claude-sonnet-5',
    }]);
    expect(fs.statSync(path.join(directory, 'proxy-events.jsonl')).mode & 0o777).toBe(0o600);

    const combinedLogs = stdoutSpy.mock.calls.map(([line]) => line).join('') +
      fs.readFileSync(path.join(directory, 'proxy-events.jsonl'), 'utf8');
    for (const forbidden of [
      'PRIVATE_SYSTEM_PROMPT', 'PRIVATE_USER_PROMPT', 'PRIVATE_REASONING_TEXT',
      'PRIVATE_BODY', 'PRIVATE_EXTRA', 'PRIVATE_LABEL', 'PRIVATE_STOP_REASON',
      'Unexpected end', 'SyntaxError',
    ]) {
      expect(combinedLogs).not.toContain(forbidden);
    }
  });

  it('succeeds without emitting a rejection event for valid native Anthropic replies including max_tokens and fenced JSON', async () => {
    const pool = buildPool('anthropic', [
      { id: 'claude-sonnet-5', efforts: ['medium'], protocols: ['messages'], contextWindow: 1_000_000 },
    ]);
    for (const envelope of [
      {
        content: [
          { type: 'thinking', thinking: 'reasoning' },
          { type: 'text', text: JSON.stringify(VALID_CLASSIFICATION) },
        ],
        stop_reason: 'max_tokens',
        usage: { input_tokens: 2540, output_tokens: 2048 },
      },
      {
        content: [
          { type: 'thinking', thinking: 'reasoning' },
          { type: 'text', text: `\`\`\`json\n${JSON.stringify(VALID_CLASSIFICATION)}\n\`\`\`` },
        ],
        stop_reason: 'end_turn',
      },
    ]) {
      const execute = jest.fn(async () => ({
        statusCode: 200,
        headers: { 'x-request-id': 'req-anth-valid' },
        body: Buffer.from(JSON.stringify(envelope)),
      }));
      const result = await runWith(pool, execute);
      expect(result).toEqual({
        classification: VALID_CLASSIFICATION,
        successfulClassifier: { model: 'anthropic/claude-sonnet-5', effort: 'medium' },
        degradedReason: null,
        actualAttempts: 1,
      });
    }
    expect(readProxyEvents()).toEqual([]);
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('correlates the proxy X-Request-ID through createRoutingProviderExecutor with one metered attempt', async () => {
    const pool = buildPool('anthropic', [
      { id: 'claude-sonnet-5', efforts: ['max'], protocols: ['messages'], contextWindow: 1_000_000 },
      { id: 'claude-opus-5-5', efforts: ['medium'], protocols: ['messages'], contextWindow: 1_000_000 },
    ]);
    const adapter = {
      name: 'anthropic',
      isEnabled: () => true,
      getTargetHost: () => 'api.anthropic.com',
      getAuthHeaders: () => ({ 'x-api-key': 'sk-ant-test', 'anthropic-version': '2023-06-01' }),
      getBasePath: () => '',
      getTargetScheme: () => 'https',
    };
    const proxyRequest = jest.fn((_req, res) => {
      res.setHeader('X-Request-ID', 'c075ef47-8bcc-4985-a42b-4fdc2394fd90');
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'c075ef47-8bcc-4985-a42b-4fdc2394fd90' });
      res.end(Buffer.from(JSON.stringify({
        content: [{ type: 'thinking', thinking: 'exhausted' }],
        stop_reason: 'max_tokens',
      })));
    });
    const executor = createRoutingProviderExecutor({
      getAdapter: provider => provider === 'anthropic' ? adapter : null,
      proxyRequest,
      checkRateLimit: () => false,
    });

    const result = await runClassifierAttempts({
      classifierPlan: {
        system_prompt: 'classify',
        prompt: 'task',
        ranked_choices: rankByModel(pool, ['anthropic/claude-sonnet-5', 'anthropic/claude-opus-5-5']),
      },
      pool, executor, observer: { record: jest.fn() }, eligibilityRequest: {},
      clock: createSystemClock(), deadline: Date.now() + 90_000,
      attemptTimeoutMs: CLASSIFIER_ATTEMPT_TIMEOUT_MS, maxAttempts: CLASSIFIER_MAX_ATTEMPTS, purpose: PURPOSE,
    });

    expect(result).toEqual({
      classification: null,
      successfulClassifier: null,
      degradedReason: 'invalid_classifier_output',
      actualAttempts: 1,
    });
    expect(proxyRequest).toHaveBeenCalledTimes(1);
    expect(readProxyEvents()).toEqual([{
      timestamp: expect.any(String),
      event: ANTHROPIC_REJECTION_EVENTS.missing_text.max_tokens,
      level: 'warn',
      status: 200,
      request_id: 'c075ef47-8bcc-4985-a42b-4fdc2394fd90',
      provider: 'anthropic',
      model: 'anthropic/claude-sonnet-5',
    }]);
  });

  it('does not affect execution when diagnostics are missing, unsafe, or cannot be written', async () => {
    const pool = buildPool('anthropic', [
      { id: 'claude-sonnet-5', efforts: ['max'], protocols: ['messages'], contextWindow: 1_000_000 },
    ]);
    const body = Buffer.from(JSON.stringify({ content: [], stop_reason: 'max_tokens' }));

    // Missing headers and unsafe x-request-id
    for (const headers of [undefined, { 'x-request-id': 'bad id\nnewline' }, { 'x-request-id': '_leading-underscore' }]) {
      const result = await runWith(pool, jest.fn(async () => ({ statusCode: 200, headers, body })));
      expect(result).toEqual({
        classification: null, successfulClassifier: null, degradedReason: 'invalid_classifier_output', actualAttempts: 1,
      });
    }
    for (const event of readProxyEvents()) {
      expect(event).not.toHaveProperty('request_id');
    }

    // Unwritable token log directory
    const blocker = path.join(directory, 'not-a-directory');
    fs.writeFileSync(blocker, '');
    process.env.AWF_TOKEN_LOG_DIR = path.join(blocker, 'logs');
    await expect(runWith(pool, jest.fn(async () => ({
      statusCode: 200, headers: { 'x-request-id': 'req-unwritable' }, body,
    })))).resolves.toEqual({
      classification: null, successfulClassifier: null, degradedReason: 'invalid_classifier_output', actualAttempts: 1,
    });

    // Throwing stdout
    stdoutSpy.mockImplementation(() => { throw new Error('EPIPE'); });
    await expect(runWith(pool, jest.fn(async () => ({
      statusCode: 200, headers: { 'x-request-id': 'req-epipe' }, body,
    })))).resolves.toEqual({
      classification: null, successfulClassifier: null, degradedReason: 'invalid_classifier_output', actualAttempts: 1,
    });
  });

  it.each([
    ['copilot', 'test-model', 'responses', { output_text: 'not json' }],
    ['copilot', 'test-model', 'chat-completions', { choices: [{ message: { content: 'not json' } }] }],
    ['copilot', 'claude-sonnet-5', 'messages', { content: [{ type: 'thinking', thinking: 'x' }], stop_reason: 'max_tokens' }],
    ['openai', 'gpt-5.4', 'responses', { output_text: 'not json' }],
  ])('does not emit native Anthropic rejection diagnostics for %s (%s)', async (provider, modelId, protocol, body) => {
    const pool = buildPool(provider, [
      { id: modelId, efforts: ['low'], protocols: [protocol], contextWindow: 128_000 },
    ]);
    const result = await runWith(pool, jest.fn(async () => ({
      statusCode: 200,
      headers: { 'x-request-id': 'req-other-provider' },
      body: Buffer.from(JSON.stringify(body)),
    })));
    expect(result).toEqual({
      classification: null,
      successfulClassifier: null,
      degradedReason: 'invalid_classifier_output',
      actualAttempts: 1,
    });
    expect(readProxyEvents()).toEqual([]);
    expect(stdoutSpy).not.toHaveBeenCalled();
  });

  it('preserves availability and timeout retries without emitting rejection diagnostics on non-2xx or timeout failures', async () => {
    const pool = buildPool('anthropic', [
      { id: 'claude-sonnet-5', efforts: ['max'], protocols: ['messages'], contextWindow: 1_000_000 },
      { id: 'claude-opus-5-5', efforts: ['medium'], protocols: ['messages'], contextWindow: 1_000_000 },
    ]);
    const rankedChoices = rankByModel(pool, ['anthropic/claude-sonnet-5', 'anthropic/claude-opus-5-5']);
    const validResponse = {
      statusCode: 200,
      headers: { 'x-request-id': 'req-retry-2' },
      body: Buffer.from(JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify(VALID_CLASSIFICATION) }],
        stop_reason: 'end_turn',
      })),
    };
    const execute503 = jest.fn()
      .mockResolvedValueOnce({ statusCode: 503, body: Buffer.from('{}') })
      .mockResolvedValueOnce(validResponse);

    await expect(runWith(pool, execute503, { rankedChoices })).resolves.toEqual({
      classification: VALID_CLASSIFICATION,
      successfulClassifier: { model: 'anthropic/claude-opus-5-5', effort: 'medium' },
      degradedReason: null,
      actualAttempts: 2,
    });
    expect(execute503).toHaveBeenCalledTimes(2);

    jest.useFakeTimers();
    try {
      const executeTimeout = jest.fn()
        .mockImplementationOnce(() => new Promise(() => {}))
        .mockResolvedValueOnce(validResponse);
      const pending = runWith(pool, executeTimeout, {
        rankedChoices,
        deadline: Date.now() + 90_000,
      });
      await jest.advanceTimersByTimeAsync(CLASSIFIER_ATTEMPT_TIMEOUT_MS);
      await expect(pending).resolves.toEqual({
        classification: VALID_CLASSIFICATION,
        successfulClassifier: { model: 'anthropic/claude-opus-5-5', effort: 'medium' },
        degradedReason: null,
        actualAttempts: 2,
      });
      expect(executeTimeout).toHaveBeenCalledTimes(2);
      expect(executeTimeout.mock.calls[0][1].signal.aborted).toBe(true);
    } finally {
      jest.useRealTimers();
    }
    expect(readProxyEvents()).toEqual([]);
  });
});
