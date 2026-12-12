import * as http from 'http';
import * as path from 'path';

/* eslint-disable @typescript-eslint/no-require-imports */
const root = path.join(__dirname, '..', '..', 'containers');
const { createServerHandler } = require(path.join(root, 'enclave', 'mcp-server', 'server-http.js'));
const {
  dispatchJsonRpc,
  parseJsonRpcBody,
  MCP_PROTOCOL_VERSION,
  TOOL_NAME,
} = require(path.join(root, 'enclave', 'mcp-server', 'mcp-protocol.js'));
const {
  createMcpServer,
  createBoundedToolAdmissionAudit,
  createSingleToolAdmission,
  safeCapabilityEquals,
} = require(path.join(root, 'enclave', 'mcp-server', 'server.js'));
const { createExecutorHandler } = require(path.join(root, 'enclave', 'script-executor', 'executor-handler.js'));
const {
  CANONICAL_ERROR_RESPONSE_JSON,
  validateEnclaveScriptRequest,
} = require(path.join(root, 'bounded-execution', 'finite-disclosure.js'));
const {
  createEnclaveInformationBudgetLedger,
} = require(path.join(root, 'bounded-execution', 'sensitivity-ledger.js'));
/* eslint-enable @typescript-eslint/no-require-imports */
import { createRpcTestHarness } from './mcp-server.test-utils';

const capability = '0123456789abcdef0123456789abcdef';
const validArguments = {
  privateRepo: 'octo/private',
  schema: { type: 'boolean' },
  script: 'import json\nopen("out", "w").write(json.dumps(True))',
};

const { rpc, fakeBroker, canonicalErrorBroker } = createRpcTestHarness(CANONICAL_ERROR_RESPONSE_JSON);

describe('AWF enclave MCP protocol', () => {
  it('bounds repeated per-run tool-admission audit events', () => {
    const lifecycle = jest.fn();
    const audit = createBoundedToolAdmissionAudit({ lifecycle }, 2);
    for (let index = 0; index < 5; index++) {
      audit.lifecycle('tool-admission', { status: 'rejected', reason: 'tool-call-cap' });
    }
    audit.lifecycle('other-event', { status: 'retained' });

    expect(lifecycle.mock.calls).toEqual([
      ['tool-admission', { status: 'rejected', reason: 'tool-call-cap' }],
      ['tool-admission', { status: 'rejected', reason: 'tool-call-cap' }],
      ['tool-admission', { phase: 'diagnostics', status: 'limit-reached' }],
      ['other-event', { status: 'retained' }],
    ]);
  });

  it.each(['busy', 'tool-call-cap'])('records protected %s rejection without changing the public response', async reason => {
    const lifecycle = jest.fn();
    const handler = canonicalErrorBroker();
    const response = await dispatchJsonRpc(rpc('tools/call', { name: TOOL_NAME, arguments: validArguments }), {
      handlers: { [TOOL_NAME]: handler },
      diagnosticAudit: { lifecycle },
      ...(reason === 'busy' ? { tryAcquireToolCall: () => undefined }
        : { toolCallBudget: { tryConsume: () => false } }),
    });
    expect(response.result.structuredContent).toEqual({ status: 'error' });
    expect(lifecycle).toHaveBeenCalledWith('tool-admission', {
      status: 'rejected', reason, executorKind: 'script',
    });
    expect(JSON.stringify(lifecycle.mock.calls)).not.toContain(validArguments.script);
  });

  it('implements initialization and the initialized notification', async () => {
    const deps = { handlers: { [TOOL_NAME]: canonicalErrorBroker() }, maxScriptBytes: 65536 };
    const initialized = await dispatchJsonRpc(rpc('initialize', {}), deps);
    expect(initialized).toMatchObject({
      jsonrpc: '2.0',
      id: 1,
      result: {
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'awf-enclave' },
      },
    });
    expect(await dispatchJsonRpc({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }, deps)).toBeUndefined();
  });

  it('echoes a supported protocol version requested by the client', async () => {
    const deps = { handlers: { [TOOL_NAME]: canonicalErrorBroker() }, maxScriptBytes: 65536 };
    for (const requested of ['2025-11-25', '2025-06-18']) {
      const response = await dispatchJsonRpc(
        rpc('initialize', { protocolVersion: requested, clientInfo: { name: 'copilot', version: '1.0.83' } }),
        deps,
      );
      expect(response.result.protocolVersion).toBe(requested);
    }
  });

  it('falls back to the newest supported protocol version for an unknown request', async () => {
    const deps = { handlers: { [TOOL_NAME]: canonicalErrorBroker() }, maxScriptBytes: 65536 };
    const response = await dispatchJsonRpc(rpc('initialize', { protocolVersion: '1999-01-01' }), deps);
    expect(response.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    expect(MCP_PROTOCOL_VERSION).toBe('2025-11-25');
  });

  it('does not advertise revisions that require unsupported batch handling', async () => {
    const deps = { handlers: { [TOOL_NAME]: canonicalErrorBroker() }, maxScriptBytes: 65536 };
    const response = await dispatchJsonRpc(rpc('initialize', { protocolVersion: '2025-03-26' }), deps);
    expect(response.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
  });

  it('publishes one static tool without trusted configuration or repository data', async () => {
    const response = await dispatchJsonRpc(rpc('tools/list', {}), {
      handlers: { [TOOL_NAME]: canonicalErrorBroker() },
      maxScriptBytes: 65536,
      repositories: ['should-never-appear'],
      runtime: 'gvisor',
      sensitivity: 'confidential',
      model: 'private-model',
    });
    expect(response.result.tools).toHaveLength(1);
    expect(response.result.tools[0].name).toBe(TOOL_NAME);
    expect(response.result.tools[0].inputSchema).toMatchObject({
      required: ['privateRepo', 'schema', 'script'],
      additionalProperties: false,
    });
    expect(JSON.stringify(response)).not.toMatch(
      /should-never-appear|gvisor|confidential|private-model|budget/i,
    );
  });

  it('accepts the null tools/list params emitted by the mcpg Go SDK', async () => {
    const response = await dispatchJsonRpc(rpc('tools/list', null), {
      handlers: { [TOOL_NAME]: canonicalErrorBroker() },
      maxScriptBytes: 65536,
    });
    expect(response.result.tools).toHaveLength(1);
    expect(response.result.tools[0].name).toBe(TOOL_NAME);
  });

  it('rejects non-empty tools/list params', async () => {
    const response = await dispatchJsonRpc(rpc('tools/list', { unexpected: true }), {
      handlers: { [TOOL_NAME]: canonicalErrorBroker() },
      maxScriptBytes: 65536,
    });
    expect(response).toMatchObject({ error: { code: -32602 } });
  });

  it('returns canonical structured success without isError', async () => {
    const response = await dispatchJsonRpc(rpc('tools/call', {
      name: TOOL_NAME,
      arguments: validArguments,
    }), {
      handlers: { [TOOL_NAME]: fakeBroker('{"status":"ok","result":true}') },
      maxScriptBytes: 65536,
    });
    expect(response).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {
        content: [{ type: 'text', text: '{"status":"ok","result":true}' }],
        structuredContent: { status: 'ok', result: true },
      },
    });
    expect(JSON.stringify(response)).not.toContain('isError');
  });

  it('passes the exact request AbortSignal as the handler third argument', async () => {
    const cancellation = new AbortController();
    const handle = jest.fn((_request: unknown, respond: (json: string) => void, _options: { signal: AbortSignal }) => {
      respond('{"status":"ok","result":true}');
    });
    await dispatchJsonRpc(rpc('tools/call', {
      name: TOOL_NAME,
      arguments: validArguments,
    }), {
      handlers: { [TOOL_NAME]: { handle } },
      maxScriptBytes: 65536,
      signal: cancellation.signal,
    });
    expect(handle).toHaveBeenCalledWith(validArguments, expect.any(Function), { signal: cancellation.signal });
    expect(handle.mock.calls[0][2].signal).toBe(cancellation.signal);
  });

  it.each([
    CANONICAL_ERROR_RESPONSE_JSON,
    '{"status":"unexpected"}',
  ])('collapses every broker outcome failure to one public result (%s)', async (outcome) => {
    const response = await dispatchJsonRpc(rpc('tools/call', {
      name: TOOL_NAME,
      arguments: validArguments,
    }), {
      handlers: { [TOOL_NAME]: fakeBroker(outcome) },
      maxScriptBytes: 65536,
    });
    expect(response.result.structuredContent).toEqual({ status: 'error' });
    expect(response.result.content).toEqual([
      { type: 'text', text: '{"status":"error"}' },
    ]);
    expect(response.result).not.toHaveProperty('isError');
  });

  it('passes only exact finite-disclosure arguments and canonically rejects extras', async () => {
    const requests: unknown[] = [];
    const validatingBroker = {
      handle(request: unknown, respond: (value: string) => void) {
        requests.push(request);
        const validation = validateEnclaveScriptRequest(request);
        respond(validation.valid ? '{"status":"ok","result":true}' : CANONICAL_ERROR_RESPONSE_JSON);
        return Promise.resolve();
      },
    };
    const response = await dispatchJsonRpc(rpc('tools/call', {
      name: TOOL_NAME,
      arguments: { ...validArguments, runtime: 'runc' },
    }), { handlers: { [TOOL_NAME]: validatingBroker }, maxScriptBytes: 65536 });
    expect(requests).toEqual([{ ...validArguments, runtime: 'runc' }]);
    expect(response.result.structuredContent).toEqual({ status: 'error' });
  });

  it('uses JSON-RPC errors only for malformed protocol requests', async () => {
    const deps = { handlers: { [TOOL_NAME]: canonicalErrorBroker() }, maxScriptBytes: 65536 };
    await expect(dispatchJsonRpc(rpc('unknown'), deps)).resolves.toMatchObject({
      error: { code: -32601 },
    });

    await expect(dispatchJsonRpc(rpc('tools/call', { name: 'other', arguments: {} }), deps))
      .resolves.toMatchObject({ error: { code: -32602 } });
    expect(parseJsonRpcBody(Buffer.from('{"jsonrpc":"2.0","id":1,"id":2}'))).toBeUndefined();
  });

  it('admits only one unified enclave tool call at a time', async () => {
    const tryAcquireToolCall = createSingleToolAdmission();
    let finishFirst: (() => void) | undefined;
    const handler = {
      handle: (_request: unknown, respond: (value: string) => void) => new Promise<void>((resolve) => {
        finishFirst = () => {
          respond('{"status":"ok","result":true}');
          resolve();
        };
      }),
    };
    const deps = {
      handlers: { [TOOL_NAME]: handler },
      maxScriptBytes: 65536,
      tryAcquireToolCall,
    };
    const first = dispatchJsonRpc(rpc('tools/call', {
      name: TOOL_NAME,
      arguments: validArguments,
    }), deps);
    await Promise.resolve();
    const busy = await dispatchJsonRpc(rpc('tools/call', {
      name: TOOL_NAME,
      arguments: validArguments,
    }), deps);

    expect(busy.result).toEqual({
      content: [{ type: 'text', text: '{"status":"error"}' }],
      structuredContent: { status: 'error' },
    });
    finishFirst!();
    await expect(first).resolves.toMatchObject({
      result: { structuredContent: { status: 'ok', result: true } },
    });

    const release = tryAcquireToolCall();
    expect(release).toEqual(expect.any(Function));
    release();
  });

  it('authenticates a private bearer capability in constant-length comparisons', () => {
    expect(safeCapabilityEquals(`Bearer ${capability}`, capability)).toBe(true);
    expect(safeCapabilityEquals(`Bearer ${capability.slice(1)}`, capability)).toBe(false);
    expect(safeCapabilityEquals(capability, capability)).toBe(false);
  });
});

describe('server enclave MCP tool', () => {
  const name = 'enclave_http_request';
  const socketPath = `.awf-mcp-${process.pid}.sock`;
  const broker = http.createServer();
  const handler = createServerHandler(socketPath);
  const deps = { handlers: { [name]: handler } };
  const call = (args: unknown) => dispatchJsonRpc(rpc('tools/call', { name, arguments: args }), deps);

  beforeAll(async () => {
    await new Promise<void>(resolve => broker.listen(socketPath, resolve));
  });
  afterAll(async () => {
    handler.close();
    await new Promise<void>(resolve => broker.close(() => resolve()));
  });

  it('lists only the HTTP tool and forwards arguments as JSON to the private broker', async () => {
    const list = await dispatchJsonRpc(rpc('tools/list'), deps);
    expect(list.result.tools).toEqual([expect.objectContaining({ name })]);
    expect(await dispatchJsonRpc(rpc('tools/call', { name: TOOL_NAME, arguments: {} }), deps))
      .toMatchObject({ error: { code: -32602 } });
    const args = { method: 'PUT', path: '/item', headers: { 'x-id': '42' }, body: 'data' };
    const result = { status: 201, headers: {}, body: 'created' };
    const received = jest.fn();
    broker.once('request', async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      received(req.method, req.url, req.headers['x-id'], JSON.parse(body));
      res.end(JSON.stringify(result));
    });
    expect((await call(args)).result).toEqual({
      content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result,
    });
    expect(received).toHaveBeenCalledWith('POST', '/request', undefined, args);
  });

  it.each([true, false])('audits only the optional HTTP receipt (enabled=%s)', async enabled => {
    const lifecycle = jest.fn();
    const receipt = { image: 'service', requestSha256: 'a'.repeat(64), responseSha256: 'b'.repeat(64) };
    const args = { path: '/private', headers: { 'x-id': 'private-id' }, body: 'request data' };
    broker.once('request', (_req, res) => res.end(JSON.stringify({
      status: 200, headers: { 'x-result': 'private-value' }, body: 'response data',
      ...(enabled && { receipt }),
    })));
    await dispatchJsonRpc(rpc('tools/call', { name, arguments: args }), {
      ...deps, diagnosticAudit: { lifecycle },
    });
    expect(lifecycle.mock.calls).toEqual([
      ['tool-admission', { status: 'admitted', executorKind: 'server', oversized: false }],
      ...(enabled ? [['server-http-receipt', receipt]] : []),
    ]);
  });

  it('bounds the complete UTF-8 request and response and hides malformed replies', async () => {
    const error = { result: { isError: true, structuredContent: { status: 'error' } } };
    const received = jest.fn((_req: http.IncomingMessage, res: http.ServerResponse) => res.end('invalid'));
    broker.once('request', received);
    expect(await call({ path: '/', body: 'é'.repeat(512 * 1024) })).toMatchObject(error);
    expect(received).not.toHaveBeenCalled();
    expect(await call({ path: '/' })).toMatchObject(error);
    broker.once('request', (_req, res) => res.end(JSON.stringify({ body: 'a'.repeat(2 * 1024 * 1024) })));
    expect(await call({ path: '/' })).toMatchObject(error);
  });

  it('forwards a maximum-sized JSON-escaped body and safe broker errors', async () => {
    const body = '\0'.repeat(128 * 1024);
    broker.once('request', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      expect(JSON.parse(Buffer.concat(chunks).toString()).body).toBe(body);
      res.writeHead(429).end(JSON.stringify({ status: 'error', reason: 'rate_limited' }));
    });
    expect((await call({ path: '/', body })).result).toMatchObject({
      isError: true, structuredContent: { status: 'error', reason: 'rate_limited' },
    });
    broker.once('request', (_req, res) => {
      res.writeHead(400).end(JSON.stringify({ status: 'error', reason: 'sensitive detail' }));
    });
    expect((await call({ path: '/' })).result).toMatchObject({
      isError: true, structuredContent: { status: 'error', reason: 'request_failed' },
    });
  });

  it('cancels an in-flight broker request on shutdown', async () => {
    const closing = createServerHandler(socketPath);
    broker.once('request', () => closing.close());
    const response = await dispatchJsonRpc(rpc('tools/call', { name, arguments: { path: '/' } }), {
      handlers: { [name]: closing },
    });
    expect(response.result).toMatchObject({ isError: true, structuredContent: { status: 'error' } });
  });
});

describe('AWF enclave MCP HTTP framing', () => {
  let server: http.Server;
  let port: number;

  beforeEach(async () => {
    server = createMcpServer({
      handlers: {
        [TOOL_NAME]: canonicalErrorBroker(),
        enclave_http_request: {
          handle: async (args: { body: string }) => ({
            content: [{ type: 'text', text: String(args.body.length) }],
            structuredContent: { size: args.body.length },
          }),
        },
      },
      capability,
      maxScriptBytes: 65536,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test listener');
    port = address.port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  function request(body: string, authorization?: string) {
    return new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: authorization ? { authorization } : {},
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve({
          status: res.statusCode || 0,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      req.on('error', reject);
      req.end(body);
    });
  }

  it('rejects unauthenticated requests before dispatch', async () => {
    const response = await request(JSON.stringify(rpc('tools/list')));
    expect(response.status).toBe(401);
    expect(JSON.parse(response.body).error.code).toBe(-32001);
  });

  it('accepts authenticated JSON-RPC and emits no notification body', async () => {
    const listed = await request(
      JSON.stringify(rpc('tools/list')),
      `Bearer ${capability}`,
    );
    expect(listed.status).toBe(200);
    expect(JSON.parse(listed.body).result.tools).toHaveLength(2);

    const notified = await request(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      `Bearer ${capability}`,
    );
    expect(notified).toEqual({ status: 202, body: '' });
  });

  it('accepts worst-case JSON escaping for the configured maximum request body', async () => {
    const response = await request(
      JSON.stringify(rpc('tools/call', { name: 'enclave_http_request', arguments: { path: '/', body: '\0'.repeat(128 * 1024) } })),
      'Bearer ' + capability,
    );
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body).result.structuredContent.size).toBe(128 * 1024);
  });
});

describe('unified enclave ledger and timing', () => {
  it('debits the shared ledger with executor kind script', () => {
    const ledger = createEnclaveInformationBudgetLedger(new Map([
      ['Octo/Private', { sensitivity: 'confidential' }],
    ]));
    expect(ledger.tryDebit('octo/private', 4, 'script')).toBe(true);
    expect(ledger.tryDebit('OCTO/PRIVATE', 4, 'agent')).toBe(true);
    expect(ledger.tryDebit('octo/private', 1, 'script')).toBe(false);
  });

  it('includes executor cleanup in the selected timing bucket', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const clock = {
      nowMs: () => now,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        now += ms;
      },
    };
    const ledger = { tryDebit: jest.fn(() => true) };
    const broker = createExecutorHandler({
      config: {
        maxInvocations: 2,
        timeoutSeconds: 30,
        primaryBackend: 'docker',
        executorBackend: 'docker',
      },
      seedMap: new Map([['octo/private', { seedId: 'a'.repeat(16), sensitivity: 'internal' }]]),
      runId: 'a'.repeat(16),
      audit: { failure: jest.fn(), invocation: jest.fn() },
      telemetry: { emit: jest.fn() },
      ledger,
      executorKind: 'script',
      uniformTiming: true,
      responseJitterSource: () => 0,
      clock,
      runner: {
        runInvocation: async () => {
          now += 5;
          return { exitCode: 0, timedOut: false };
        },
      },
      workspace: {
        createInvocationWorkspace: () => ({ outPath: 'unused' }),
        readQueryOutput: () => 'true',
        destroyInvocationWorkspace: () => {
          now += 70;
        },
      },
    });
    let result = '';
    await broker.handle(validArguments, (value: string) => { result = value; });
    expect(result).toBe('{"status":"ok","result":true}');
    expect(ledger.tryDebit).toHaveBeenCalledWith('octo/private', 6, 'script');
    expect(sleeps).toEqual([25]);
    expect(now).toBe(100);
  });

  it('allows free-form string fields only for trusted repositories', async () => {
    const schema = {
      type: 'object',
      fields: {
        disposition: { type: 'enum', values: ['dispatch', 'ignore'] },
        rationale: { type: 'string' },
      },
    };
    const request = { ...validArguments, schema };
    const run = jest.fn(async () => ({ exitCode: 0, timedOut: false }));
    const workspace = {
      createInvocationWorkspace: () => ({ outPath: 'unused' }),
      readQueryOutput: () => '{"disposition":"dispatch","rationale":"Free-form trusted rationale."}',
      destroyInvocationWorkspace: () => undefined,
    };
    const createBroker = (sensitivity: 'trusted' | 'public') => createExecutorHandler({
      config: {
        maxInvocations: 1,
        timeoutSeconds: 30,
        primaryBackend: 'docker',
        executorBackend: 'docker',
        maxOutputBytes: 8192,
      },
      seedMap: new Map([['octo/private', { seedId: 'a'.repeat(16), sensitivity }]]),
      runId: 'a'.repeat(16),
      audit: { failure: jest.fn(), invocation: jest.fn() },
      telemetry: { emit: jest.fn() },
      executorKind: 'script',
      clock: { nowMs: () => 0, sleep: async () => undefined },
      runner: { runInvocation: run },
      workspace,
    });

    let trustedResult = '';
    await createBroker('trusted').handle(request, (value: string) => { trustedResult = value; });
    expect(trustedResult).toBe(
      '{"status":"ok","result":{"disposition":"dispatch","rationale":"Free-form trusted rationale."}}',
    );
    expect(run).toHaveBeenCalledTimes(1);

    let publicResult = '';
    await createBroker('public').handle(request, (value: string) => { publicResult = value; });
    expect(publicResult).toBe(CANONICAL_ERROR_RESPONSE_JSON);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('buckets repository and budget rejection classes to the same public boundary', async () => {
    async function rejected(seedMap: Map<string, unknown>, debit: boolean) {
      let now = 0;
      const broker = createExecutorHandler({
        config: {
          maxInvocations: 1,
          timeoutSeconds: 30,
          primaryBackend: 'docker',
          executorBackend: 'docker',
        },
        seedMap,
        runId: 'a'.repeat(16),
        audit: { failure: jest.fn(), invocation: jest.fn() },
        telemetry: { emit: jest.fn() },
        ledger: { tryDebit: () => debit },
        executorKind: 'script',
        uniformTiming: true,
        responseJitterSource: () => 0,
        clock: {
          nowMs: () => now,
          sleep: async (ms: number) => { now += ms; },
        },
        runner: {},
      });
      let result = '';
      await broker.handle(validArguments, (value: string) => { result = value; });
      return { now, result };
    }
    const unknown = await rejected(new Map(), true);
    const exhausted = await rejected(new Map([
      ['octo/private', { seedId: 'a'.repeat(16), sensitivity: 'confidential' }],
    ]), false);
    expect(unknown).toEqual({ now: 100, result: CANONICAL_ERROR_RESPONSE_JSON });
    expect(exhausted).toEqual(unknown);
  });

  it('buckets invocation-count exhaustion instead of revealing remaining capacity', async () => {
    let now = 0;
    const clock = {
      nowMs: () => now,
      sleep: async (ms: number) => { now += ms; },
    };
    const broker = createExecutorHandler({
      config: {
        maxInvocations: 1,
        timeoutSeconds: 30,
        primaryBackend: 'docker',
        executorBackend: 'docker',
      },
      seedMap: new Map(),
      runId: 'a'.repeat(16),
      audit: { failure: jest.fn(), invocation: jest.fn() },
      telemetry: { emit: jest.fn() },
      ledger: { tryDebit: jest.fn() },
      executorKind: 'script',
      uniformTiming: true,
      responseJitterSource: () => 0,
      clock,
      runner: {},
    });
    await broker.handle(validArguments, () => undefined);
    const startedAt = now;
    let response = '';
    await broker.handle(validArguments, (value: string) => { response = value; });
    expect(response).toBe(CANONICAL_ERROR_RESPONSE_JSON);
    expect(now - startedAt).toBe(100);
  });

  it('starts an exhausted invocation timing bucket after queued work completes', async () => {
    let now = 0;
    const sleeps: number[] = [];
    const handler = createExecutorHandler({
      config: {
        maxInvocations: 1,
        timeoutSeconds: 30,
        primaryBackend: 'docker',
        executorBackend: 'docker',
      },
      seedMap: new Map([['octo/private', { seedId: 'a'.repeat(16), sensitivity: 'internal' }]]),
      runId: 'a'.repeat(16),
      audit: { failure: jest.fn(), invocation: jest.fn() },
      telemetry: { emit: jest.fn() },
      ledger: { tryDebit: () => true },
      executorKind: 'script',
      uniformTiming: true,
      responseJitterSource: () => 0,
      clock: {
        nowMs: () => now,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          now += ms;
        },
      },
      runner: {
        runInvocation: async () => {
          now += 50;
          return { exitCode: 0, timedOut: false };
        },
      },
      workspace: {
        createInvocationWorkspace: () => ({ outPath: 'unused' }),
        readQueryOutput: () => 'true',
        destroyInvocationWorkspace: () => undefined,
      },
    });
    const responses: string[] = [];
    const first = handler.handle(validArguments, (value: string) => responses.push(value));
    const second = handler.handle(validArguments, (value: string) => responses.push(value));
    await Promise.all([first, second]);

    expect(responses).toEqual(['{"status":"ok","result":true}', CANONICAL_ERROR_RESPONSE_JSON]);
    expect(sleeps).toEqual([50, 100]);
    expect(now).toBe(200);
  });
});
