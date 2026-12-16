/**
 * Tests for token-tracker.js (schema validation)
 */

const fs = require('fs');

require('./test-helpers/token-tracker-setup');

const {
  trackTokenUsage,
  trackWebSocketTokenUsage,
  validateTokenUsageRecord,
  writeTokenUsage,
  closeLogStream,
  TOKEN_LOG_FILE,
} = require('./token-tracker');
const {
  buildTokenUsageRecord,
  buildTokenDiagRecord,
  incrementTokenMetrics,
  validateTokenDiagRecord,
  TOKEN_DIAG_SCHEMA,
  TOKEN_USAGE_SCHEMA,
} = require('./token-persistence');
const { EventEmitter } = require('events');
const { buildAnthropicUsageFrames, buildFrame, buildHttpUpgradeHeader } = require('./test-helpers/websocket-frame-helpers');

afterAll(async () => {
  await closeLogStream();
});

// ── validateTokenUsageRecord ─────────────────────────────────────────

describe('validateTokenUsageRecord', () => {
  const validRecord = {
    _schema: 'token-usage/v0.0.0-dev',
    timestamp: '2025-01-01T00:00:00.000Z',
    event: 'token_usage',
    request_id: 'req-123',
    provider: 'anthropic',
    model: 'claude-sonnet-4-20250514',
    path: '/v1/messages',
    status: 200,
    streaming: false,
    input_tokens: 100,
    output_tokens: 50,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    duration_ms: 1234,
  };

  test('accepts a valid record', () => {
    expect(validateTokenUsageRecord(validRecord)).toBe(true);
  });

  test('published schema permits legacy records and priced zero but rejects partial baseline evidence', () => {
    const Ajv = require('ajv/dist/2020');
    const validate = new Ajv({ strict: false, validateFormats: false })
      .compile(require('../../schemas/token-usage.schema.json'));
    const pair = { baseline_model: 'claude-sonnet-5-5', baseline_ai_credits: 0 };
    expect(validate(validRecord)).toBe(true);
    expect(validate({ ...validRecord, ...pair })).toBe(true);
    expect(validate({ ...validRecord, baseline_model: pair.baseline_model })).toBe(false);
    expect(validate({ ...validRecord, baseline_ai_credits: 0 })).toBe(false);
    expect(validate({ ...validRecord, ...pair, baseline_ai_credits: -1 })).toBe(false);
  });

  test('accepts a record with optional response_bytes', () => {
    expect(validateTokenUsageRecord({ ...validRecord, response_bytes: 512 })).toBe(true);
  });

  test('accepts any semver version in _schema', () => {
    expect(validateTokenUsageRecord({ ...validRecord, _schema: 'token-usage/v1.2.3' })).toBe(true);
    expect(validateTokenUsageRecord({ ...validRecord, _schema: 'token-usage/v0.26.0' })).toBe(true);
    expect(validateTokenUsageRecord({ ...validRecord, _schema: 'token-usage/v0.0.0-dev' })).toBe(true);
  });

  test('rejects a record with wrong _schema', () => {
    expect(validateTokenUsageRecord({ ...validRecord, _schema: 'wrong/v99' })).toBe(false);
  });

  test('rejects a record with non-semver _schema', () => {
    expect(validateTokenUsageRecord({ ...validRecord, _schema: 'token-usage/v1' })).toBe(false);
  });

  test('rejects a record missing _schema', () => {
    const { _schema, ...noSchema } = validRecord;
    expect(validateTokenUsageRecord(noSchema)).toBe(false);
  });

  test('rejects a record with non-string timestamp', () => {
    expect(validateTokenUsageRecord({ ...validRecord, timestamp: 1234567890 })).toBe(false);
  });

  test('rejects a record missing event', () => {
    const { event, ...noEvent } = validRecord;
    expect(validateTokenUsageRecord(noEvent)).toBe(false);
  });

  test('rejects a record with non-number input_tokens', () => {
    expect(validateTokenUsageRecord({ ...validRecord, input_tokens: '100' })).toBe(false);
  });

  test('rejects a record with non-boolean streaming', () => {
    expect(validateTokenUsageRecord({ ...validRecord, streaming: 'true' })).toBe(false);
  });

  test('rejects a record missing a required field', () => {
    const { model, ...noModel } = validRecord;
    expect(validateTokenUsageRecord(noModel)).toBe(false);
  });

  test('rejects null without throwing', () => {
    expect(validateTokenUsageRecord(null)).toBe(false);
  });

  test('rejects undefined without throwing', () => {
    expect(validateTokenUsageRecord(undefined)).toBe(false);
  });

  test('rejects a non-object primitive without throwing', () => {
    expect(validateTokenUsageRecord('not-an-object')).toBe(false);
    expect(validateTokenUsageRecord(42)).toBe(false);
  });
});

describe('shared token usage helpers', () => {
  test.each([true, false, undefined])('preserves cache inclusion when observed: %s', flag => {
    const usage = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, cache_write_tokens: 0 };
    if (flag !== undefined) usage.input_tokens_include_cache = flag;
    const record = buildTokenUsageRecord(usage, {
      requestId: 'cache-flag', provider: 'openai', model: 'gpt', reqPath: '/responses',
      status: 200, streaming: false, duration: 1, responseBytes: 1,
    });
    if (flag === undefined) expect(record).not.toHaveProperty('input_tokens_include_cache');
    else expect(record.input_tokens_include_cache).toBe(flag);
  });

  test('uses the upstream endpoint classification for Decisions reasoning with a logical path', () => {
    const record = buildTokenUsageRecord({
      input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 3,
    }, {
      requestId: 'decision-record', provider: 'openai', model: 'gpt', reqPath: '/responses',
      status: 200, streaming: false, duration: 1, responseBytes: 1,
      purpose: 'routing_classification', isDecisionEndpoint: true,
    });
    expect(record).toMatchObject({ path: '/responses', reasoning_tokens: 3 });
  });

  test('preserves canonical endpoint provenance for classification records', () => {
    const record = buildTokenUsageRecord({
      input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0,
    }, {
      requestId: 'decisions-record', provider: 'openai', model: 'gpt', reqPath: '/v1/decisions',
      pathSource: 'canonical_endpoint', status: 200, streaming: false, duration: 1, responseBytes: 1,
      purpose: 'routing_classification',
    });
    expect(record).toMatchObject({ path: '/v1/decisions', path_source: 'canonical_endpoint' });
  });

  test('buildTokenUsageRecord returns schema-compatible record shape', () => {
    const record = buildTokenUsageRecord({
      input_tokens: 10,
      output_tokens: 5,
      cache_read_tokens: 2,
      cache_write_tokens: 1,
    }, {
      requestId: 'helper-record-test',
      provider: 'openai',
      model: null,
      reqPath: '/v1/chat/completions',
      status: 200,
      streaming: false,
      duration: 123,
      responseBytes: 456,
      steering: { type: 'ai_credit', threshold: 90, conversation: '0123456789ab', first: true },
      requestedEndpoint: '/chat/completions',
      upstreamEndpoint: '/responses',
    });

    expect(record).toMatchObject({
      event: 'token_usage',
      request_id: 'helper-record-test',
      provider: 'openai',
      model: 'unknown',
      path: '/v1/chat/completions',
      status: 200,
      streaming: false,
      input_tokens: 10,
      output_tokens: 5,
      cache_read_tokens: 2,
      cache_write_tokens: 1,
      duration_ms: 123,
      response_bytes: 456,
      steering: { type: 'ai_credit', threshold: 90 },
      steering_delivery: {
        type: 'ai_credit', trigger: 'threshold', threshold: 90, conversation: '0123456789ab', first: true,
      },
      requested_endpoint: '/chat/completions',
      upstream_endpoint: '/responses',
    });
    expect(validateTokenUsageRecord(record)).toBe(true);
  });

  test('buildTokenUsageRecord writes steering only for the first delivery of a threshold', () => {
    const usage = { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 };
    const base = {
      requestId: 'later-delivery', provider: 'openai', model: 'gpt-5-mini', reqPath: '/v1/responses',
      status: 200, streaming: false, duration: 1, responseBytes: 1,
    };
    const later = buildTokenUsageRecord(usage, {
      ...base,
      steering: { type: 'timeout', threshold: 80, conversation: 'abcdef012345', first: false },
    });
    expect(later.steering).toBeUndefined();
    expect(later.steering_delivery).toEqual({
      type: 'timeout', trigger: 'threshold', threshold: 80, conversation: 'abcdef012345', first: false,
    });
    expect(validateTokenUsageRecord(later)).toBe(true);

    const stored = buildTokenUsageRecord(usage, {
      ...base,
      steering: { type: 'ai_credit', threshold: 95, conversation: null, first: true },
    });
    expect(stored.steering).toEqual({ type: 'ai_credit', threshold: 95 });
    expect(stored.steering_delivery).toEqual({
      type: 'ai_credit', trigger: 'threshold', threshold: 95, conversation: null, first: true,
    });

    // The "little left" notice has no threshold: it is recorded only in
    // steering_delivery, even on its first delivery.
    const littleLeft = buildTokenUsageRecord(usage, {
      ...base,
      steering: { type: 'timeout', trigger: 'little_left', threshold: null, conversation: 'abcdef012345', first: true },
    });
    expect(littleLeft.steering).toBeUndefined();
    expect(littleLeft.steering_delivery).toEqual({
      type: 'timeout', trigger: 'little_left', threshold: null, conversation: 'abcdef012345', first: true,
    });
    expect(validateTokenUsageRecord(littleLeft)).toBe(true);
    for (const [trigger, threshold] of [['threshold', 50], ['hit', null]]) {
      const outputNotice = buildTokenUsageRecord(usage, {
        ...base,
        steering: { type: 'token', trigger, threshold, conversation: 'abcdef012345', first: true },
      });
      expect(outputNotice.steering_delivery).toEqual({
        type: 'token', trigger, threshold, conversation: 'abcdef012345', first: true,
      });
      expect(outputNotice.steering).toBeUndefined();
      expect(validateTokenUsageRecord(outputNotice)).toBe(true);
    }
    const schema = JSON.parse(fs.readFileSync(require('path').join(__dirname, '..', '..', 'schemas', 'token-usage.schema.json'), 'utf8'));
    const deliverySchema = schema.properties.steering_delivery;
    expect(deliverySchema.required).toContain('trigger');
    expect(deliverySchema.properties.trigger.enum).toEqual(['threshold', 'little_left', 'hit']);
    expect(deliverySchema.properties.threshold.enum).toContain(null);
    expect(schema.properties.steering.properties.threshold.enum).toEqual([80, 90, 95, 99]);

    const none = buildTokenUsageRecord(usage, base);
    expect(none.steering).toBeUndefined();
    expect(none.steering_delivery).toBeUndefined();
  });

  test('buildTokenUsageRecord persists a trusted request purpose and omits it otherwise', () => {
    const usage = { input_tokens: 1, output_tokens: 2, cache_read_tokens: 0, cache_write_tokens: 0 };
    const opts = {
      requestId: 'purpose-record-test',
      provider: 'copilot',
      model: 'gpt-5.4',
      reqPath: '/chat/completions',
      status: 200,
      streaming: false,
      duration: 12,
      responseBytes: 34,
    };

    const routingRecord = buildTokenUsageRecord(usage, { ...opts, purpose: 'routing_classification' });
    expect(routingRecord.purpose).toBe('routing_classification');
    expect(validateTokenUsageRecord(routingRecord)).toBe(true);

    const agentRecord = buildTokenUsageRecord(usage, opts);
    expect(agentRecord).not.toHaveProperty('purpose');
    expect(validateTokenUsageRecord(agentRecord)).toBe(true);

    const schema = JSON.parse(fs.readFileSync(require('path').join(__dirname, '..', '..', 'schemas', 'token-usage.schema.json'), 'utf8'));
    expect(schema.properties.purpose.enum).toContain('routing_classification');
  });

  describe('caller attribution', () => {
    const { parseCallerHeader } = require('./caller-header');
    const schema = JSON.parse(fs.readFileSync(require('path').join(__dirname, '..', '..', 'schemas', 'token-usage.schema.json'), 'utf8'));
    const usage = { input_tokens: 7, output_tokens: 3, cache_read_tokens: 1, cache_write_tokens: 0 };
    const opts = {
      requestId: 'caller-record-test',
      provider: 'copilot',
      model: 'gpt-5.4',
      reqPath: '/chat/completions',
      status: 200,
      streaming: true,
      duration: 42,
      responseBytes: 99,
    };

    function expectSchemaCompatible(record) {
      expect(validateTokenUsageRecord(record)).toBe(true);
      if ('purpose' in record) expect(schema.properties.purpose.enum).toContain(record.purpose);
      if ('caller_source' in record) expect(schema.properties.caller_source.enum).toContain(record.caller_source);
      if ('agent_name' in record) {
        expect(record.agent_name).toMatch(new RegExp(schema.properties.agent_name.pattern));
        expect(record.agent_name.length).toBeLessThanOrEqual(schema.properties.agent_name.maxLength);
      }
    }

    test('buildTokenUsageRecord records a sub-agent caller', () => {
      const record = buildTokenUsageRecord(usage, { ...opts, caller: parseCallerHeader('subagent/file-summarizer') });
      expect(record).toMatchObject({
        purpose: 'subagent',
        agent_name: 'file-summarizer',
        caller_source: 'caller_header',
      });
      expectSchemaCompatible(record);
    });

    test('buildTokenUsageRecord records the main-agent caller without agent_name', () => {
      const record = buildTokenUsageRecord(usage, { ...opts, caller: parseCallerHeader('main') });
      expect(record).toMatchObject({ purpose: 'agent', caller_source: 'caller_header' });
      expect(record).not.toHaveProperty('agent_name');
      expectSchemaCompatible(record);
    });

    test('buildTokenUsageRecord is unchanged when no caller is present', () => {
      jest.useFakeTimers({ now: new Date('2026-01-02T03:04:05.678Z') });
      try {
        const expected = {
          _schema: TOKEN_USAGE_SCHEMA,
          timestamp: '2026-01-02T03:04:05.678Z',
          event: 'token_usage',
          request_id: 'caller-record-test',
          provider: 'copilot',
          model: 'gpt-5.4',
          path: '/chat/completions',
          status: 200,
          streaming: true,
          input_tokens: 7,
          output_tokens: 3,
          cache_read_tokens: 1,
          cache_write_tokens: 0,
          duration_ms: 42,
          response_bytes: 99,
        };
        expect(buildTokenUsageRecord(usage, opts)).toStrictEqual(expected);
        expect(buildTokenUsageRecord(usage, { ...opts, caller: null })).toStrictEqual(expected);
        for (const value of ['x'.repeat(129), 'subagent/file summarizer', 'subagent/', 'admin', 'main, main']) {
          expect(buildTokenUsageRecord(usage, { ...opts, caller: parseCallerHeader(value) })).toStrictEqual(expected);
        }
      } finally {
        jest.useRealTimers();
      }
    });

    test('buildTokenUsageRecord prefers the AWF purpose over a caller header', () => {
      const classifier = buildTokenUsageRecord(usage, { ...opts, purpose: 'routing_classification' });
      expect(classifier).toMatchObject({ purpose: 'routing_classification', caller_source: 'awf' });
      expect(classifier).not.toHaveProperty('agent_name');
      expectSchemaCompatible(classifier);

      const spoofed = buildTokenUsageRecord(usage, {
        ...opts,
        purpose: 'routing_classification',
        caller: parseCallerHeader('subagent/x'),
      });
      expect(spoofed).toMatchObject({ purpose: 'routing_classification', caller_source: 'awf' });
      expect(spoofed).not.toHaveProperty('agent_name');
      expectSchemaCompatible(spoofed);
    });
  });

  test('incrementTokenMetrics is a no-op when metrics sink is missing', () => {
    expect(() => {
      incrementTokenMetrics(null, 'anthropic', { input_tokens: 1, output_tokens: 2 });
    }).not.toThrow();
  });
});

describe('token-diag schema helpers', () => {
  test('buildTokenDiagRecord returns schema-compatible record shape', () => {
    const record = buildTokenDiagRecord('MODEL_ALIAS_REWRITE', {
      provider: 'copilot',
      original_model: 'gpt-5.5',
      resolved_model: 'gpt-5.4',
    });
    expect(record).toMatchObject({
      _schema: TOKEN_DIAG_SCHEMA,
      event: 'MODEL_ALIAS_REWRITE',
    });
    expect(validateTokenDiagRecord(record)).toBe(true);
  });

  test('validateTokenDiagRecord rejects invalid diag schema record', () => {
    expect(validateTokenDiagRecord({
      _schema: 'token-diag/v1',
      timestamp: new Date().toISOString(),
      event: 'MODEL_ALIAS_REWRITE',
      data: {},
    })).toBe(false);
  });
});

// ── JSONL records include _schema field ───────────────────────────────

/**
 * Build a writable mock stream that captures all written chunks.
 * The `written` getter parses the accumulated JSONL and returns records.
 */
function makeMockStream() {
  const chunks = [];
  const stream = {
    writableEnded: false,
    fd: 123,
    write: jest.fn((chunk, cb) => {
      chunks.push(chunk);
      if (typeof cb === 'function') cb();
      return true;
    }),
    end: jest.fn((cb) => { stream.writableEnded = true; if (cb) cb(); }),
    on: jest.fn(),
    get writtenRecords() {
      return chunks.map(c => JSON.parse(c.trim()));
    },
  };
  return stream;
}

describe('token-usage JSONL record schema field', () => {
  let mockStream;
  let mkdirSyncSpy;
  let createWriteStreamSpy;

  beforeEach(async () => {
    // Close any open log stream so the next getLogStream() call creates a fresh one.
    await closeLogStream();

    mockStream = makeMockStream();

    // Redirect fs.mkdirSync and fs.createWriteStream so the module writes to our
    // in-memory stream rather than the unwritable /var/log/api-proxy path.
    mkdirSyncSpy = jest.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    createWriteStreamSpy = jest.spyOn(fs, 'createWriteStream').mockReturnValue(mockStream);
  });

  afterEach(async () => {
    mkdirSyncSpy.mockRestore();
    createWriteStreamSpy.mockRestore();
    await closeLogStream();
  });

  test('writeTokenUsage serializes _schema with semver version into the JSONL stream', () => {
    const record = {
      _schema: 'token-usage/v0.0.0',
      timestamp: new Date().toISOString(),
      event: 'token_usage',
      request_id: 'direct-write-test',
      provider: 'openai',
      model: 'gpt-4o',
      path: '/v1/chat/completions',
      status: 200,
      streaming: false,
      input_tokens: 1,
      output_tokens: 1,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      duration_ms: 10,
    };

    writeTokenUsage(record);

    expect(mockStream.write).toHaveBeenCalledTimes(1);
    const parsed = mockStream.writtenRecords[0];
    expect(parsed._schema).toMatch(/^token-usage\/v\d+\.\d+\.\d+(-\w+)?$/);
    expect(parsed.request_id).toBe('direct-write-test');
  });

  test('writeTokenUsage fdatasyncs the stream fd after a successful write callback', () => {
    const fdatasyncSyncSpy = jest.spyOn(fs, 'fdatasyncSync').mockImplementation(() => undefined);
    const record = {
      _schema: 'token-usage/v0.0.0',
      timestamp: new Date().toISOString(),
      event: 'token_usage',
      request_id: 'fdatasync-test',
      provider: 'openai',
      model: 'gpt-4o',
      path: '/v1/chat/completions',
      status: 200,
      streaming: false,
      input_tokens: 1,
      output_tokens: 1,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      duration_ms: 10,
    };

    try {
      writeTokenUsage(record);
      expect(fdatasyncSyncSpy).toHaveBeenCalledWith(123);
    } finally {
      fdatasyncSyncSpy.mockRestore();
    }
  });

  test('writeTokenUsage swallows fdatasync failures after the write callback', () => {
    const fdatasyncSyncSpy = jest.spyOn(fs, 'fdatasyncSync').mockImplementation(() => {
      throw new Error('disk flush failed');
    });
    const record = {
      _schema: 'token-usage/v0.0.0',
      timestamp: new Date().toISOString(),
      event: 'token_usage',
      request_id: 'fdatasync-error-test',
      provider: 'openai',
      model: 'gpt-4o',
      path: '/v1/chat/completions',
      status: 200,
      streaming: false,
      input_tokens: 1,
      output_tokens: 1,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      duration_ms: 10,
    };

    try {
      expect(() => writeTokenUsage(record)).not.toThrow();
      expect(fdatasyncSyncSpy).toHaveBeenCalledWith(123);
    } finally {
      fdatasyncSyncSpy.mockRestore();
    }
  });

  test('trackTokenUsage HTTP path writes versioned _schema to the stream', (done) => {
    const proxyRes = new EventEmitter();
    proxyRes.headers = { 'content-type': 'application/json' };
    proxyRes.statusCode = 200;

    trackTokenUsage(proxyRes, {
      requestId: 'schema-field-http',
      provider: 'openai',
      path: '/v1/chat/completions',
      startTime: Date.now(),
      metrics: null,
    });

    proxyRes.emit('data', Buffer.from(JSON.stringify({
      model: 'gpt-4o',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })));
    proxyRes.emit('end');

    setTimeout(() => {
      const usageRecords = mockStream.writtenRecords.filter(
        r => r.event === 'token_usage' && r.request_id === 'schema-field-http',
      );
      expect(usageRecords).toHaveLength(1);
      const parsed = usageRecords[0];
      expect(parsed._schema).toMatch(/^token-usage\/v\d+\.\d+\.\d+(-\w+)?$/);
      expect(parsed.request_id).toBe('schema-field-http');
      done();
    }, 20);
  });

  test('tracks Decisions usage with a logical path and observed cache inclusion', () => {
    const proxyRes = new EventEmitter();
    proxyRes.headers = { 'content-type': 'application/json' };
    proxyRes.statusCode = 200;
    trackTokenUsage(proxyRes, {
      requestId: 'private-decisions', provider: 'openai', path: '/decisions', pathSource: 'logical_request',
      purpose: 'routing_classification', automaticDecision: true, isDecisionEndpoint: true,
      startTime: Date.now(), metrics: null,
    });
    proxyRes.emit('data', Buffer.from(JSON.stringify({
      model: 'gpt', usage: { input_tokens: 10, output_tokens: 5,
        input_tokens_details: { cached_tokens: 2 }, output_tokens_details: { reasoning_tokens: 3 } },
    })));
    proxyRes.emit('end');
    expect(mockStream.writtenRecords.find(r => r.request_id === 'private-decisions')).toMatchObject({
      path: '/decisions', path_source: 'logical_request', input_tokens_include_cache: true, reasoning_tokens: 3,
    });
  });

  test('trackWebSocketTokenUsage path writes versioned _schema to the stream', (done) => {
    const socket = new EventEmitter();

    trackWebSocketTokenUsage(socket, {
      requestId: 'schema-field-ws',
      provider: 'anthropic',
      path: '/v1/messages',
      startTime: Date.now(),
      metrics: null,
    });

    socket.emit('data', buildAnthropicUsageFrames());
    socket.emit('close');

    setTimeout(() => {
      const usageRecords = mockStream.writtenRecords.filter(
        r => r.event === 'token_usage' && r.request_id === 'schema-field-ws',
      );
      expect(usageRecords).toHaveLength(1);
      const parsed = usageRecords[0];
      expect(parsed._schema).toMatch(/^token-usage\/v\d+\.\d+\.\d+(-\w+)?$/);
      expect(parsed.request_id).toBe('schema-field-ws');
      done();
    }, 20);
  });

  test('trackTokenUsage HTTP path persists the caller fields', (done) => {
    const { parseCallerHeader } = require('./caller-header');
    const proxyRes = new EventEmitter();
    proxyRes.headers = { 'content-type': 'application/json' };
    proxyRes.statusCode = 200;

    trackTokenUsage(proxyRes, {
      requestId: 'caller-http',
      provider: 'openai',
      path: '/v1/chat/completions',
      startTime: Date.now(),
      metrics: null,
      caller: parseCallerHeader('subagent/file-summarizer'),
    });

    proxyRes.emit('data', Buffer.from(JSON.stringify({
      model: 'gpt-4o',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })));
    proxyRes.emit('end');

    setTimeout(() => {
      const [parsed] = mockStream.writtenRecords.filter(r => r.request_id === 'caller-http');
      expect(parsed).toMatchObject({ purpose: 'subagent', agent_name: 'file-summarizer', caller_source: 'caller_header' });
      done();
    }, 20);
  });

  test('trackWebSocketTokenUsage path persists the caller fields', (done) => {
    const { parseCallerHeader } = require('./caller-header');
    const socket = new EventEmitter();

    trackWebSocketTokenUsage(socket, {
      requestId: 'caller-ws',
      provider: 'anthropic',
      path: '/v1/messages',
      startTime: Date.now(),
      metrics: null,
      caller: parseCallerHeader('main'),
    });

    socket.emit('data', buildAnthropicUsageFrames());
    socket.emit('close');

    setTimeout(() => {
      const [parsed] = mockStream.writtenRecords.filter(r => r.request_id === 'caller-ws');
      expect(parsed).toMatchObject({ purpose: 'agent', caller_source: 'caller_header' });
      expect(parsed).not.toHaveProperty('agent_name');
      done();
    }, 20);
  });

  test('trackTokenUsage HTTP path persists optional budget fields returned by onUsage', (done) => {
    const proxyRes = new EventEmitter();
    proxyRes.headers = { 'content-type': 'application/json' };
    proxyRes.statusCode = 200;

    trackTokenUsage(proxyRes, {
      requestId: 'budget-fields-http',
      provider: 'openai',
      path: '/v1/chat/completions',
      startTime: Date.now(),
      metrics: null,
      onUsage: () => ({
        ai_credits_this_response: 0.01,
        ai_credits_total: 0.05,
        ai_credits_pricing_catalog_id: 'github/gh-aw/model-pricing',
        ai_credits_pricing_catalog_version: 'sha256:test-http-catalog',
        ai_credits_pricing_estimate: { basis: 'family', donorCount: 3 },
      }),
    });

    proxyRes.emit('data', Buffer.from(JSON.stringify({
      model: 'gpt-4o',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })));
    proxyRes.emit('end');

    setTimeout(() => {
      const usageRecords = mockStream.writtenRecords.filter(
        r => r.event === 'token_usage' && r.request_id === 'budget-fields-http',
      );
      expect(usageRecords).toHaveLength(1);
      const parsed = usageRecords[0];
      expect(parsed).toMatchObject({
        request_id: 'budget-fields-http',
        ai_credits_this_response: 0.01,
        ai_credits_total: 0.05,
        ai_credits_pricing_catalog_id: 'github/gh-aw/model-pricing',
        ai_credits_pricing_catalog_version: 'sha256:test-http-catalog',
        ai_credits_pricing_estimate: { basis: 'family', donorCount: 3 },
      });
      expect(validateTokenUsageRecord(parsed)).toBe(true);
      done();
    }, 20);
  });

  test('trackTokenUsage HTTP path omits optional budget fields when onUsage returns undefined', (done) => {
    const proxyRes = new EventEmitter();
    proxyRes.headers = { 'content-type': 'application/json' };
    proxyRes.statusCode = 200;

    trackTokenUsage(proxyRes, {
      requestId: 'budget-fields-http-none',
      provider: 'openai',
      path: '/v1/chat/completions',
      startTime: Date.now(),
      metrics: null,
      onUsage: () => undefined,
    });

    proxyRes.emit('data', Buffer.from(JSON.stringify({
      model: 'gpt-4o',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })));
    proxyRes.emit('end');

    setTimeout(() => {
      const usageRecords = mockStream.writtenRecords.filter(
        r => r.event === 'token_usage' && r.request_id === 'budget-fields-http-none',
      );
      expect(usageRecords).toHaveLength(1);
      const parsed = usageRecords[0];
      expect(parsed.ai_credits_this_response).toBeUndefined();
      expect(parsed.ai_credits_total).toBeUndefined();
      expect(parsed.ai_credits_pricing_catalog_id).toBeUndefined();
      expect(parsed.ai_credits_pricing_catalog_version).toBeUndefined();
      done();
    }, 20);
  });

  test('trackWebSocketTokenUsage path persists optional budget fields returned by onUsage', (done) => {
    const socket = new EventEmitter();

    trackWebSocketTokenUsage(socket, {
      requestId: 'budget-fields-ws',
      provider: 'anthropic',
      path: '/v1/messages',
      startTime: Date.now(),
      metrics: null,
      onUsage: () => ({
        ai_credits_this_response: 0.02,
        baseline_model: 'claude-sonnet-5-5', baseline_ai_credits: 0.123456,
        ai_credits_total: 0.08,
        ai_credits_pricing_catalog_id: 'github/gh-aw/model-pricing',
        ai_credits_pricing_catalog_version: 'sha256:test-ws-catalog',
        ai_credits_pricing_estimate: { basis: 'backend', donorCount: 4 },
      }),
    });

    socket.emit('data', buildAnthropicUsageFrames());
    socket.emit('close');

    setTimeout(() => {
      const usageRecords = mockStream.writtenRecords.filter(
        r => r.event === 'token_usage' && r.request_id === 'budget-fields-ws',
      );
      expect(usageRecords).toHaveLength(1);
      const parsed = usageRecords[0];
      expect(parsed).toMatchObject({
        request_id: 'budget-fields-ws',
        ai_credits_this_response: 0.02,
        baseline_model: 'claude-sonnet-5-5', baseline_ai_credits: 0.123456,
        ai_credits_total: 0.08,
        ai_credits_pricing_catalog_id: 'github/gh-aw/model-pricing',
        ai_credits_pricing_catalog_version: 'sha256:test-ws-catalog',
        ai_credits_pricing_estimate: { basis: 'backend', donorCount: 4 },
      });
      expect(validateTokenUsageRecord(parsed)).toBe(true);
      done();
    }, 20);
  });

  test.each([
    ['response.completed', 'b', { input_tokens: 5, output_tokens: 2 }, false],
    ['response.incomplete', 'b', { input_tokens: 5 }, false],
    ['response.created', 'b', undefined, false],
    ['response.done', 'a', { input_tokens: 10, output_tokens: 4 }, true],
    ['response.completed', undefined, { input_tokens: 5, output_tokens: 2 }, false],
  ])('prices only single-response WebSocket rollups: %s (%s)', (type, id, usage, priced) => {
    const socket = new EventEmitter();
    const requestId = `multiple-${type}`;
    const onUsage = jest.fn(() => ({
      ai_credits_this_response: 0.02, baseline_model: 'gpt-6.1-sol', baseline_ai_credits: 0.03,
    }));
    trackWebSocketTokenUsage(socket, { requestId, provider: 'openai', path: '/responses', startTime: Date.now(), onUsage });
    socket.emit('data', buildHttpUpgradeHeader());
    socket.emit('data', buildFrame(JSON.stringify({ type: 'response.created', response: { id: 'a' } })));
    socket.emit('data', buildFrame(JSON.stringify({
      type: 'response.completed', response: { id: 'a', usage: { input_tokens: 10, output_tokens: 4 } },
    })));
    socket.emit('data', buildFrame(JSON.stringify({ type, response: { id, usage } })));
    socket.emit('close');
    expect(onUsage).toHaveBeenCalledTimes(1);
    const records = mockStream.writtenRecords.filter(r => r.request_id === requestId && r.event === 'token_usage');
    expect(records).toHaveLength(1);
    expect(records[0].ai_credits_this_response).toBe(0.02);
    if (priced) {
      expect(records[0]).toMatchObject({ baseline_model: 'gpt-6.1-sol', baseline_ai_credits: 0.03 });
    } else {
      expect(records[0]).not.toHaveProperty('baseline_model');
      expect(records[0]).not.toHaveProperty('baseline_ai_credits');
    }
  });

  test('trackWebSocketTokenUsage path omits optional budget fields when onUsage returns undefined', (done) => {
    const socket = new EventEmitter();

    trackWebSocketTokenUsage(socket, {
      requestId: 'budget-fields-ws-none',
      provider: 'anthropic',
      path: '/v1/messages',
      startTime: Date.now(),
      metrics: null,
      onUsage: () => undefined,
    });

    socket.emit('data', buildAnthropicUsageFrames());
    socket.emit('close');

    setTimeout(() => {
      const usageRecords = mockStream.writtenRecords.filter(
        r => r.event === 'token_usage' && r.request_id === 'budget-fields-ws-none',
      );
      expect(usageRecords).toHaveLength(1);
      const parsed = usageRecords[0];
      expect(parsed.ai_credits_this_response).toBeUndefined();
      expect(parsed.ai_credits_total).toBeUndefined();
      expect(parsed.ai_credits_pricing_catalog_id).toBeUndefined();
      expect(parsed.ai_credits_pricing_catalog_version).toBeUndefined();
      done();
    }, 20);
  });
});

describe('token-usage file sentinel', () => {
  test('creates token-usage.jsonl even before first usage record', async () => {
    await closeLogStream();
    if (fs.existsSync(TOKEN_LOG_FILE)) {
      fs.unlinkSync(TOKEN_LOG_FILE);
    }

    let isolated;
    jest.isolateModules(() => {
      isolated = require('./token-persistence');
    });

    try {
      expect(fs.existsSync(isolated.TOKEN_LOG_FILE)).toBe(true);
    } finally {
      await isolated.closeLogStream();
    }
  });

  test('creates audit records with owner-only permissions', async () => {
    const originalDir = process.env.AWF_TOKEN_LOG_DIR;
    const auditDir = fs.mkdtempSync('/tmp/awf-audit-permissions-');
    process.env.AWF_TOKEN_LOG_DIR = auditDir;
    let isolated;
    jest.isolateModules(() => {
      isolated = require('./token-persistence');
    });

    try {
      isolated.auditTrack('UPSTREAM_ERROR_RESPONSE', { response_body: 'redacted' });
      await isolated.closeLogStream();
      expect(fs.statSync(isolated.AUDIT_LOG_FILE).mode & 0o777).toBe(0o600);
    } finally {
      if (originalDir === undefined) delete process.env.AWF_TOKEN_LOG_DIR;
      else process.env.AWF_TOKEN_LOG_DIR = originalDir;
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  test('creates upstream error records with owner-only permissions', async () => {
    const originalDir = process.env.AWF_TOKEN_LOG_DIR;
    const auditDir = fs.mkdtempSync('/tmp/awf-upstream-error-permissions-');
    process.env.AWF_TOKEN_LOG_DIR = auditDir;
    let isolated;
    jest.isolateModules(() => {
      isolated = require('./token-persistence');
    });

    try {
      isolated.auditUpstreamErrorResponse({ request_id: 'req-1', response_body: 'redacted' });
      await isolated.closeLogStream();
      const fd = fs.openSync(isolated.UPSTREAM_ERROR_LOG_FILE, 'r');
      try {
        expect(fs.fstatSync(fd).mode & 0o777).toBe(0o600);
        const record = JSON.parse(fs.readFileSync(fd, 'utf8'));
        expect(record).toMatchObject({
          event: 'UPSTREAM_ERROR_RESPONSE',
          request_id: 'req-1',
          response_body: 'redacted',
        });
      } finally {
        fs.closeSync(fd);
      }
    } finally {
      if (originalDir === undefined) delete process.env.AWF_TOKEN_LOG_DIR;
      else process.env.AWF_TOKEN_LOG_DIR = originalDir;
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });
});

// ── AWF_VERSION env var propagated as exact _schema value ─────────────
//
// Uses jest.isolateModules() to load a fresh token-tracker instance with a
// controlled AWF_VERSION env var so the test verifies the exact _schema value
// emitted, not just the semver pattern.

describe('token-usage _schema exact version from AWF_VERSION', () => {
  test('emits exact AWF_VERSION in _schema field', (done) => {
    const origVersion = process.env.AWF_VERSION;
    process.env.AWF_VERSION = '9.8.7';

    // Load an isolated copy of token-tracker with AWF_VERSION=9.8.7 already set
    let isolated;
    jest.isolateModules(() => {
      isolated = require('./token-tracker');
    });

    // Restore env var right away — the isolated module already captured it
    process.env.AWF_VERSION = origVersion;

    const mockStream = makeMockStream();
    const mkdirSpy = jest.spyOn(fs, 'mkdirSync').mockReturnValue(undefined);
    const writeStreamSpy = jest.spyOn(fs, 'createWriteStream').mockReturnValue(mockStream);

    const proxyRes = new EventEmitter();
    proxyRes.headers = { 'content-type': 'application/json' };
    proxyRes.statusCode = 200;

    isolated.trackTokenUsage(proxyRes, {
      requestId: 'exact-version-test',
      provider: 'openai',
      path: '/v1/chat/completions',
      startTime: Date.now(),
      metrics: null,
    });

    proxyRes.emit('data', Buffer.from(JSON.stringify({
      model: 'gpt-4o',
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    })));
    proxyRes.emit('end');

    setTimeout(async () => {
      mkdirSpy.mockRestore();
      writeStreamSpy.mockRestore();
      await isolated.closeLogStream();

      const usageRecords = mockStream.writtenRecords.filter(r => r._schema);
      expect(usageRecords).toHaveLength(1);
      const parsed = usageRecords[0];
      expect(parsed._schema).toBe('token-usage/v9.8.7');
      expect(parsed.request_id).toBe('exact-version-test');
      done();
    }, 20);
  });
});
