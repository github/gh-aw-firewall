import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { hostExecutorResultDigest } from '../../../src/enclave/host-executor-protocol';
import { harness, harnessPath, implementationSource, root } from './fixtures';

describe('bounded MCP acceptance check diagnostics', () => {
  const sentinel = 'PRIVATE_TOKEN_CAPABILITY_PAYLOAD_/private/path';
  const canonical = (status = 'error') => ({
    jsonrpc: '2.0', id: 9,
    result: { structuredContent: { status }, content: [{ type: 'text', text: JSON.stringify({ status }) }] },
  });
  beforeEach(() => jest.spyOn(console, 'log').mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it('reports missing directories instead of silently treating them as an empty inventory', async () => {
    const context: { check?: Record<string, unknown> } = {};
    await expect(harness.acceptanceCheck(context, 'guest-timeout', 'resource-baseline',
      () => harness.resourceRecords(path.join(root, sentinel, 'missing')))).rejects.toThrow();
    expect(context.check).toMatchObject({ reason: 'resource-inventory-failed', inventory: {
      operation: 'directory-lstat', directory: 'missing', code: 'ENOENT',
    } });
    expect(JSON.stringify(context)).not.toContain(sentinel);
  });

  it.each(['directory-readdir', 'record-open', 'record-fstat', 'record-read', 'record-close',
    'record-validate', 'record-parse', 'record-identity'])(
    'identifies the exact failed inventory operation: %s', async operation => {
      const directory = fs.mkdtempSync(path.join(root, '.resource-reader-'));
      const file = path.join(directory, `${'a'.repeat(32)}-${'b'.repeat(32)}.resources.json`);
      const nodeFs = require('fs') as typeof fs;
      const context: { check?: Record<string, unknown> } = {};
      try {
        fs.writeFileSync(file, operation === 'record-parse' ? sentinel : JSON.stringify({
          state: 'pending', runId: 'a'.repeat(32),
          invocationId: (operation === 'record-identity' ? 'c' : 'b').repeat(32),
        }), { mode: 0o600 });
        if (operation === 'directory-readdir') {
          jest.spyOn(nodeFs, 'readdirSync').mockImplementation(() => {
            throw Object.assign(new Error(sentinel), { code: 'EACCES' });
          });
        }
        const ioError = () => { throw Object.assign(new Error(sentinel), { code: 'EIO' }); };
        if (operation === 'record-open') jest.spyOn(nodeFs, 'openSync').mockImplementation(ioError);
        if (operation === 'record-fstat') jest.spyOn(nodeFs, 'fstatSync').mockImplementation(ioError);
        if (operation === 'record-read') jest.spyOn(nodeFs, 'readSync').mockImplementation(ioError);
        if (operation === 'record-close') {
          const close = fs.closeSync;
          jest.spyOn(nodeFs, 'closeSync').mockImplementation(fd => { close(fd); ioError(); });
        }
        if (operation === 'record-validate') fs.chmodSync(file, 0o644);
        await expect(harness.acceptanceCheck(context, 'guest-timeout', 'resource-baseline',
          () => harness.resourceRecords(directory))).rejects.toThrow();
        expect(context.check).toMatchObject({ reason: 'resource-inventory-failed', inventory: { operation } });
        expect(JSON.stringify(context)).not.toContain(sentinel);
      } finally {
        jest.restoreAllMocks();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('compares producer directory identity and namespaces without exporting either identity', () => {
    const directory = fs.mkdtempSync(path.join(root, '.resource-producer-'));
    const nodeFs = require('fs') as typeof fs;
    try {
      fs.mkdirSync(path.join(directory, 'diagnostics'), { mode: 0o700 });
      const file = path.join(directory, 'diagnostics', `${'a'.repeat(32)}-${'b'.repeat(32)}.json`);
      fs.writeFileSync(file, JSON.stringify({
        milestones: [], resourcePublication: {
          ownerPid: 123, status: 'published', location: 'default', recordSafe: true,
          directoryIdentity: { device: -1, inode: -1 }, mountNamespace: sentinel,
        },
      }), { mode: 0o600 });
      const originalReadlink = fs.readlinkSync;
      jest.spyOn(nodeFs, 'readlinkSync').mockImplementation((...args) => {
        if (args[0] === '/proc/self/ns/mnt') return 'observer-namespace';
        if (args[0] === '/proc/123/ns/mnt') return 'host-namespace';
        return originalReadlink(...args);
      });
      expect(harness.resourceDiscoveryEvidence(directory, 123, {})).toMatchObject({
        producer: 'published', producerDirectory: 'different',
        mountNamespace: 'different', producerNamespace: 'different', producerActive: true,
      });
      expect(JSON.stringify(harness.resourceDiscoveryEvidence(directory, 123, {}))).not.toContain(sentinel);
    } finally {
      jest.restoreAllMocks();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each(['timeout', 'cancelled'] as const)('requires both durable terminal and settled %s evidence', async outcome => {
    const identity = { runId: 'a'.repeat(32), entryId: 'script', invocationId: 'b'.repeat(32) };
    let now = 0;
    let reads = 0;
    await harness.waitForInvocationOutcome('/unused', identity, outcome, 1000, {
      now: () => now,
      sleep: async ms => { now += ms; },
      read: () => {
        reads += 1;
        return [
          { runId: identity.runId, state: 'open' },
          { ...identity, state: 'terminal', outcome, resultDigest: hostExecutorResultDigest(outcome, undefined) },
          ...(reads > 1 ? [{ ...identity, state: 'settled',
            resultDigest: hostExecutorResultDigest(outcome, undefined) }] : []),
        ].map(value => JSON.stringify(value)).join('\n');
      },
    });
    expect(reads).toBe(2);
  });

  it.each([
    ['missing-terminal', 'invocation-evidence-timeout'],
    ['other-invocation', 'invocation-evidence-timeout'],
    ['wrong-outcome', 'invocation-outcome-mismatch'],
    ['wrong-digest', 'invocation-outcome-mismatch'],
    ['other-run', 'invocation-evidence-invalid'],
    ['malformed', 'invocation-evidence-invalid'],
    ['read-failed', 'invocation-evidence-invalid'],
  ])('rejects %s evidence instead of accepting an arbitrary canonical error', async (kind, reason) => {
    const identity = { runId: 'a'.repeat(32), entryId: 'script', invocationId: 'b'.repeat(32) };
    let now = 0;
    const context: { check?: Record<string, unknown> } = {};
    await expect(harness.acceptanceCheck(context, 'guest-timeout', 'execution-validation',
      () => harness.waitForInvocationOutcome('/unused', identity, 'timeout', 100, {
        now: () => now,
        sleep: async ms => { now += ms; },
        read: () => {
          if (kind === 'read-failed') throw new Error(sentinel);
          if (kind === 'malformed') return sentinel;
          return [
            { runId: kind === 'other-run' ? 'c'.repeat(32) : identity.runId, state: 'open' },
            ...(kind === 'missing-terminal' ? [] : ['terminal', 'settled'].map(state => ({
              ...identity, state,
              invocationId: kind === 'other-invocation' ? 'c'.repeat(32) : identity.invocationId,
              ...(state === 'terminal' ? { outcome: kind === 'wrong-outcome' ? 'executor-failure' : 'timeout' } : {}),
              resultDigest: kind === 'wrong-digest' ? '0'.repeat(64) : hostExecutorResultDigest('timeout', undefined),
            }))),
          ].map(value => JSON.stringify(value)).join('\n');
        },
      }))).rejects.toThrow();
    expect(context.check).toMatchObject({ phase: 'execution-validation', status: 'failed', reason });
    expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(sentinel);
  });

  it('retains early canonical errors even when a request phase itself passes', async () => {
    const context: { check?: Record<string, unknown>; checks?: Array<Record<string, unknown>>;
      observeAdmission?: () => unknown } = {
      observeAdmission: () => ({ broker: { status: 'captured', events: [
        { phase: 'admission', status: 'rejected', reason: 'admissions-closed', secret: sentinel },
      ] } }),
    };
    await harness.acceptanceCheck(context, 'guest-cancellation', 'request', () => ({
      ...canonical(), id: 11,
    }));
    expect(context.check).toMatchObject({
      status: 'passed', response: { structuredStatus: 'error', contentMatches: true },
    });
    await harness.acceptanceCheck(context, 'guest-cancellation', 'cleanup', () => undefined);
    expect(context.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ phase: 'request', status: 'passed',
        response: expect.objectContaining({ structuredStatus: 'error' }) }),
    ]));
    expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(sentinel);
  });

  it('distinguishes every resource-discovery filter without exposing paths or owner identities', () => {
    const complete = { state: 'pending', owner: { pid: 123 }, storage: { directory: sentinel },
      directoryIdentity: { secret: sentinel }, snapshot: { secret: sentinel } };
    const records = [
      { file: 'existing', record: complete },
      { file: 'terminal', record: { ...complete, state: 'cleaned' } },
      { file: 'wrong-owner', record: { ...complete, owner: { pid: 999 } } },
      { file: 'missing-storage', record: { ...complete, storage: undefined } },
      { file: 'missing-identity', record: { ...complete, directoryIdentity: undefined } },
      { file: 'missing-snapshot', record: { ...complete, snapshot: undefined } },
    ];
    const observation = harness.observeInvocationRecords(records, new Set(['existing']), 123);
    expect(observation).toEqual({ counts: {
      newRecords: 'many', pending: 'many', ownerMatches: 'many', directoryReady: 'many',
      identityReady: 'one', snapshotReady: 'zero', eligible: 'zero',
    }, record: undefined });
    expect(harness.observeInvocationRecords([{ file: 'new', record: complete }], new Set(), 123).record)
      .toEqual({ file: 'new', record: complete });
  });

  it.each(['timeout', 'read-error'])('classifies resource discovery %s without losing request history', async kind => {
    let now = 0;
    const context: { check?: Record<string, unknown>; checks?: Array<Record<string, unknown>> } = {};
    const read = () => {
      if (kind === 'read-error') throw new Error(sentinel);
      return [];
    };
    await expect(harness.acceptanceCheck(context, 'guest-cancellation', 'resource-discovery',
      () => harness.waitForInvocationRecord('/unused', new Set(), 123, 100, {
        now: () => now, sleep: async ms => { now += ms; }, read,
      }))).rejects.toThrow();
    expect(context.check).toMatchObject({
      reason: kind === 'timeout' ? 'resource-discovery-timeout' : 'resource-inventory-failed',
    });
    if (kind === 'timeout') expect(context.check?.resources).toMatchObject({ newRecords: 'zero', eligible: 'zero' });
    expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(sentinel);
  });

  it.each(['agent-enospc', 'script-enospc', 'guest-oom'])(
    'wires every %s phase and preserves the original failure without logging its message', async step => {
      const source = implementationSource('scenarios');
      for (const phase of ['request', 'result-validation', 'cleanup']) {
        expect(source).toContain(`acceptanceCheck(context.failureContext, '${step}', '${phase}'`);
        const context: { check?: Record<string, unknown> } = {};
        const error = new Error(sentinel);
        await expect(harness.acceptanceCheck(context, step, phase, () => { throw error; }))
          .rejects.toBe(error);
        expect(context.check).toEqual({ step, phase, status: 'failed', reason: 'operation-failed' });
        await harness.acceptanceCheck(context, step, 'cleanup', () => undefined);
        expect(context.check).toEqual({ step, phase, status: 'failed', reason: 'operation-failed' });
      }
      expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(sentinel);
    },
  );

  it.each(['agent-enospc', 'script-enospc', 'guest-oom'])(
    'distinguishes canonical error and wrong-result outcomes for %s without copying values', async step => {
      for (const [status, reason] of [['error', 'expected-ok-status'], ['ok', 'result-mismatch']]) {
        const context: { check?: Record<string, unknown> } = {};
        const structured = status === 'ok' ? { status, result: sentinel } : { status };
        const response = {
          jsonrpc: '2.0', id: 9, result: {
            structuredContent: structured,
            content: [{ type: 'text', text: JSON.stringify(structured) }],
          },
        };
        await expect(harness.acceptanceCheck(context, step, 'result-validation',
          () => harness.assertExpectedToolResult(response, 9, { enospcObserved: true }, 'resource limit')))
          .rejects.toThrow('guest assertion failed');
        expect(context.check).toMatchObject({
          step, phase: 'result-validation', status: 'failed', reason,
          response: { structuredStatus: status, contentMatches: true },
        });
        expect(JSON.stringify(context)).not.toContain(sentinel);
      }
      const context: { check?: Record<string, unknown> } = {};
      await harness.acceptanceCheck(context, step, 'result-validation', () => {
        const structured = { status: 'ok', result: true };
        harness.assertExpectedToolResult({
          jsonrpc: '2.0', id: 9, result: {
            structuredContent: structured,
            content: [{ type: 'text', text: JSON.stringify(structured) }],
          },
        }, 9, true, 'resource limit');
      });
      expect(context.check).toEqual({ step, phase: 'result-validation', status: 'passed' });
      expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(sentinel);
    },
  );

  it.each([
    ['response-missing', undefined],
    ['jsonrpc-version', { ...canonical(), jsonrpc: sentinel }],
    ['request-id', { ...canonical(), id: sentinel }],
    ['jsonrpc-error', { ...canonical(), error: { message: sentinel, data: sentinel } }],
    ['result-missing', { jsonrpc: '2.0', id: 9 }],
    ['tool-is-error', { ...canonical(), result: { ...canonical().result, isError: true } }],
    ['structured-content', { ...canonical(), result: { structuredContent: { status: sentinel } } }],
    ['structured-fields', {
      ...canonical(), result: { ...canonical().result, structuredContent: { status: 'error', secret: sentinel } },
    }],
    ['content-mismatch', {
      ...canonical(), result: { ...canonical().result, content: [{ type: 'text', text: sentinel }] },
    }],
    ['expected-error-status', {
      ...canonical('ok'), result: {
        structuredContent: { status: 'ok', result: sentinel },
        content: [{ type: 'text', text: JSON.stringify({ status: 'ok', result: sentinel }) }],
      },
    }],
  ])('distinguishes %s without logging response values', async (reason, response) => {
    const context: { check?: Record<string, unknown> } = {};
    await expect(harness.acceptanceCheck(context, 'guest-failure', 'result-validation',
      () => harness.assertCanonicalToolError(response, 9))).rejects.toThrow();
    expect(context.check).toMatchObject({
      step: 'guest-failure', phase: 'result-validation', status: 'failed', reason,
    });
    expect(JSON.stringify(context)).not.toContain(sentinel);
    expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(sentinel);
  });

  it('records canonical errors as passed and exposes only response-shape flags on failure', async () => {
    const context: { check?: Record<string, unknown> } = {};
    await harness.acceptanceCheck(context, 'guest-failure', 'result-validation',
      () => harness.assertCanonicalToolError(canonical(), 9));
    expect(context.check).toEqual({ step: 'guest-failure', phase: 'result-validation', status: 'passed' });
    await expect(harness.acceptanceCheck(context, 'guest-failure', 'result-validation',
      () => harness.assertCanonicalToolError({
        ...canonical(), result: { ...canonical().result, isError: true },
      }, 9))).rejects.toThrow();
    expect(context.check?.response).toEqual({
      present: true, jsonrpcValid: true, idMatches: true, rpcError: false, resultPresent: true,
      rpcErrorClass: 'absent', toolIsError: true, structuredPresent: true,
      structuredStatus: 'error', contentMatches: true,
    });
  });

  it.each(['request', 'cleanup', 'resource-discovery', 'marker-wait', 'disconnect-validation'])(
    'names the exact failed %s operation without emitting arbitrary exception text', async phase => {
      const context: { check?: Record<string, unknown> } = {};
      await expect(harness.acceptanceCheck(context, 'guest-cancellation', phase,
        () => { throw new Error(sentinel); })).rejects.toThrow(sentinel);
      expect(context.check).toEqual({
        step: 'guest-cancellation', phase, status: 'failed', reason: 'operation-failed',
      });
      await harness.acceptanceCheck(context, 'guest-cancellation', 'request', () => undefined);
      expect(context.check?.phase).toBe(phase);
      expect(context.check?.status).toBe('failed');
      expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(sentinel);
    },
  );

  it.each<[number, string]>([
    [200, 'invalid-json'], [503, 'http-status'],
  ])('retains HTTP %s and a safe transport reason for non-JSON responses', async (status, reason) => {
    const server = http.createServer((_request, response) => {
      response.writeHead(status);
      response.end(sentinel);
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as import('net').AddressInfo;
    const context: { check?: Record<string, unknown> } = {};
    try {
      await expect(harness.acceptanceCheck(context, 'guest-failure', 'request',
        () => harness.requestMcp(`http://127.0.0.1:${address.port}`, 'test-only', 9, 'tools/call', {})))
        .rejects.toThrow();
      expect(context.check).toEqual({
        step: 'guest-failure', phase: 'request', status: 'failed', reason, httpStatus: status,
      });
      expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(sentinel);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it.each([
    ['oversized', 'response-too-large'],
    ['stalled', 'request-timeout'],
    ['interrupted', 'response-aborted'],
  ])('keeps the %s transport cause even when socket teardown emits another error', async (kind, reason) => {
    const server = http.createServer((request, response) => {
      request.resume();
      if (kind === 'oversized') response.end('x'.repeat(421 * 1024));
      else if (kind === 'interrupted') {
        response.writeHead(200, { 'content-length': '1000' });
        response.write('{');
        setImmediate(() => response.destroy());
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as import('net').AddressInfo;
    const context: { check?: Record<string, unknown> } = {};
    try {
      await expect(harness.acceptanceCheck(context, 'guest-timeout', 'request',
        () => harness.requestMcp(`http://127.0.0.1:${address.port}`, 'test-only',
          10, 'tools/call', {}, undefined, 100))).rejects.toThrow();
      expect(context.check).toMatchObject({ phase: 'request', status: 'failed', reason });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });

  it('distinguishes an invalid-params RPC rejection and retains HTTP status without copying its message', async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200);
      response.end(JSON.stringify({
        jsonrpc: '2.0', id: 9, error: { code: -32602, message: sentinel, data: sentinel },
      }));
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address() as import('net').AddressInfo;
    const context: { check?: Record<string, unknown> } = {};
    try {
      const result = await harness.requestMcp(
        `http://127.0.0.1:${address.port}`, 'test-only', 9, 'tools/call', {},
      );
      await expect(harness.acceptanceCheck(context, 'guest-failure', 'result-validation',
        () => harness.assertCanonicalToolError(result, 9))).rejects.toThrow();
      expect(context.check).toMatchObject({
        reason: 'jsonrpc-error', httpStatus: 200,
        response: { rpcError: true, rpcErrorClass: 'invalid-params' },
      });
      expect(JSON.stringify(jest.mocked(console.log).mock.calls)).not.toContain(sentinel);
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});

describe('profile-aware required container log capture', () => {
  const profiles = ['combined', 'script-only', 'agent-only'];
  const agentProxy = 'awf-enclave-agent-api-proxy';
  const containers = (profile: string) => [
    'awmg-mcpg', 'awf-enclave-mcp-server', 'awf-api-proxy',
    ...(profile === 'script-only' ? [] : [agentProxy]), 'awf-squid',
  ];
  const required = profiles.flatMap(profile => containers(profile).map(container => [profile, container]));
  type CommandResult = { status: number | null; stdout: string; stderr: string; error?: Error };
  let inspect: jest.Mock<CommandResult, [string, string[]]>;
  let isolatedHarness: typeof harness;

  beforeEach(() => {
    inspect = jest.fn((_command: string, args: string[]) => ({
      status: 0, stdout: `stdout:${args[1]}`, stderr: `stderr:${args[1]}`,
    }));
    jest.doMock('child_process', () => ({
      ...jest.requireActual('child_process'), spawnSync: inspect,
    }));
    jest.isolateModules(() => { isolatedHarness = require(harnessPath); });
  });
  afterEach(() => jest.dontMock('child_process'));

  it.each([undefined, ...profiles])('requires the exact container set and both streams for %s', profile => {
    inspect.mockImplementation((_command, args) => ({
      status: profile === 'script-only' && args[1] === agentProxy ? 1 : 0,
      stdout: `stdout:${args[1]}`, stderr: `stderr:${args[1]}`,
    }));
    const expected = containers(profile ?? 'combined');
    expect(isolatedHarness.captureContainerLogs(profile))
      .toEqual(expected.map(container => `stdout:${container}\nstderr:${container}`));
    expect(inspect.mock.calls).toEqual(expected.map(container => [
      'docker', ['logs', container], { encoding: 'utf8', maxBuffer: 1024 * 1024 },
    ]));
  });

  it.each(required)('fails closed when required %s container %s logs fail', (profile, missing) => {
    inspect.mockImplementation((_command, args) => ({
      status: args[1] === missing ? 1 : 0, stdout: '', stderr: 'private docker error',
    }));
    expect(() => isolatedHarness.captureContainerLogs(profile))
      .toThrow('Required live enclave command failed: docker');
  });

  it.each(profiles.flatMap(profile => ['spawn', 'signal', 'buffer'].map(failure => [profile, failure])))(
    'preserves %s log-capture %s failures', (profile, failure) => {
      inspect.mockReturnValue({
        status: null, stdout: 'partial stdout', stderr: 'partial stderr',
        ...(failure === 'signal' ? {} : {
          error: Object.assign(new Error('private spawn error'), {
            code: failure === 'buffer' ? 'ENOBUFS' : 'ENOENT',
          }),
        }),
      });
      expect(() => isolatedHarness.captureContainerLogs(profile))
        .toThrow('Required live enclave command failed: docker');
    },
  );

  it.each(required.flatMap(([profile, container]) => ['stdout', 'stderr'].map(stream => [profile, container, stream])))(
    'rejects sentinel leaks in %s container %s %s', (profile, container, stream) => {
      const sentinel = 'AWF_ENCLAVE_LIVE_OUTPUT_SENTINEL_synthetic';
      inspect.mockImplementation((_command, args) => ({
        status: 0,
        stdout: args[1] === container && stream === 'stdout' ? sentinel : 'safe stdout',
        stderr: args[1] === container && stream === 'stderr' ? sentinel : 'safe stderr',
      }));
      const logs = isolatedHarness.captureContainerLogs(profile);
      expect(() => isolatedHarness.assertNoSentinelLeak([], logs, sentinel)).toThrow(/captured log/);
    },
  );
});

describe('single-executor profile acceptance diagnostics', () => {
  const sentinel = 'PRIVATE_PROFILE_PAYLOAD_/private/path';
  const phases = [
    'stop-marker', 'host-stop', 'host-stop-validation', 'stop-marker-remove',
    'profile-config', 'profile-launch', 'broker-readiness', 'gateway-readiness', 'primary-readiness',
    'initialize', 'initialize-validation', 'tools-list', 'tools-validation',
    'request', 'result-validation', 'cleanup', 'stdout-read', 'stderr-read', 'container-logs', 'output-redaction',
  ];
  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  it.each(['script-only', 'agent-only'])('wires each %s operation through the shared checkpoint guard', () => {
    const source = implementationSource('scenarios');
    const block = source.slice(source.indexOf("for (const profile of ['script-only', 'agent-only'])"));
    for (const phase of phases) expect(block).toContain(`acceptanceCheck(context.failureContext, profile, '${phase}'`);
    expect(block.match(/acceptanceCheck\(context.failureContext, profile, 'request'/g)).toHaveLength(2);
    expect(block.match(/acceptanceCheck\(context.failureContext, profile, 'result-validation'/g)).toHaveLength(2);
    expect(block.indexOf("'initialize-validation'")).toBeGreaterThan(block.indexOf("'initialize'"));
    expect(block.indexOf("'tools-validation'")).toBeGreaterThan(block.indexOf("'tools-list'"));
    expect(block.indexOf("'result-validation'")).toBeGreaterThan(block.indexOf("'request'"));
    expect(block.indexOf("'output-redaction'")).toBeGreaterThan(block.indexOf("'cleanup'"));
    expect(block).toContain('() => context.captureLiveContainerLogs(profile)');
    expect(block.indexOf("'output-redaction'")).toBeGreaterThan(block.indexOf("'container-logs'"));
    expect(block).toContain('[profileStdout, profileStderr, ...profileContainerLogs]');
  });

  it.each(['script-only', 'agent-only'].flatMap(profile => phases.map(phase => [profile, phase])))(
    'preserves the exact %s/%s failure and suppresses raw details', async (profile, phase) => {
      const context: { check?: Record<string, unknown>; checks?: Array<Record<string, unknown>> } = {};
      const failure = Object.assign(new Error(sentinel), { code: 'EIO' });
      await expect(harness.acceptanceCheck(context, profile, phase, () => { throw failure; })).rejects.toBe(failure);
      await harness.acceptanceCheck(context, profile, 'cleanup', () => undefined);
      expect(context.check).toEqual({ step: profile, phase, status: 'failed', reason: 'operation-failed', code: 'EIO' });
      expect(context.checks?.slice(-1)[0]).toEqual({ step: profile, phase: 'cleanup', status: 'passed' });
      expect(JSON.stringify([context, jest.mocked(console.log).mock.calls])).not.toContain(sentinel);
    },
  );

  it.each([['script-only', 14], ['agent-only', 17]] as const)(
    'retains response shape and fixed server/tool flags for %s', async (profile, id) => {
      const context: { check?: Record<string, unknown>; checks?: Array<Record<string, unknown>> } = {};
      const response = { jsonrpc: '2.0', id, result: { serverInfo: { name: 'awmg-awf-enclave', private: sentinel } } };
      await harness.acceptanceCheck(context, profile, 'initialize', () => response);
      expect(context.check).toMatchObject({ response: { present: true, jsonrpcValid: true, idMatches: true } });
      await harness.acceptanceCheck(context, profile, 'initialize-validation',
        () => harness.assertProfileInitialize(response, id));
      expect(context.check).toMatchObject({ profile: { serverMatches: true } });
      const tools = { jsonrpc: '2.0', id: id + 1, result: {
        tools: [{ name: profile === 'script-only' ? 'enclave_run_script' : 'enclave_run_agent', description: sentinel }],
      } };
      await harness.acceptanceCheck(context, profile, 'tools-list', () => tools);
      expect(context.check).toMatchObject({ response: { idMatches: true } });
      await harness.acceptanceCheck(context, profile, 'tools-validation',
        () => harness.assertProfileTools(tools, profile, id + 1));
      expect(context.check).toMatchObject({ profile: {
        toolsArray: true, scriptPresent: profile === 'script-only', agentPresent: profile === 'agent-only',
        toolsMatch: true,
      } });
      const result = { jsonrpc: '2.0', id: id + 2, result: {
        structuredContent: { status: 'ok', result: sentinel },
        content: [{ type: 'text', text: JSON.stringify({ status: 'ok', result: sentinel }) }],
      } };
      await harness.acceptanceCheck(context, profile, 'request', () => result);
      expect(context.check).toMatchObject({ response: {
        idMatches: true, contentMatches: true, structuredStatus: 'ok',
      } });
      expect(JSON.stringify([context, jest.mocked(console.log).mock.calls])).not.toContain(sentinel);
    },
  );

  it.each(['script-only', 'agent-only'])('names a wrong broker server for %s without exporting its name', async profile => {
    const context: { check?: Record<string, unknown> } = {};
    const response = { jsonrpc: '2.0', id: 14, result: { serverInfo: { name: sentinel } } };
    await expect(harness.acceptanceCheck(context, profile, 'initialize-validation',
      () => harness.assertProfileInitialize(response, 14))).rejects.toThrow();
    expect(context.check).toMatchObject({
      reason: 'profile-initialize-invalid', profile: { serverMatches: false }, response: { idMatches: true },
    });
    expect(JSON.stringify([context, jest.mocked(console.log).mock.calls])).not.toContain(sentinel);
  });

  it.each(['both', 'missing', 'unknown', 'duplicate', 'malformed'])(
    'diagnoses %s tool declarations without exporting untrusted names', async kind => {
      const names = kind === 'both' ? ['enclave_run_script', 'enclave_run_agent']
        : kind === 'missing' ? [] : kind === 'duplicate' ? ['enclave_run_script', 'enclave_run_script'] : [sentinel];
      const response = { jsonrpc: '2.0', id: 15, result: {
        tools: kind === 'malformed' ? sentinel : names.map(name => ({ name, description: sentinel })),
      } };
      const context: { check?: Record<string, unknown> } = {};
      await expect(harness.acceptanceCheck(context, 'script-only', 'tools-validation',
        () => harness.assertProfileTools(response, 'script-only', 15))).rejects.toThrow();
      expect(context.check).toMatchObject({
        reason: 'profile-tools-invalid', profile: { toolsMatch: false, toolsArray: kind !== 'malformed' },
        response: { idMatches: true },
      });
      expect(JSON.stringify([context, jest.mocked(console.log).mock.calls])).not.toContain(sentinel);
    },
  );

  it('retains a canonical result mismatch without exporting either result', async () => {
    const context: { check?: Record<string, unknown> } = {};
    const result = { status: 'ok', result: sentinel };
    const response = { jsonrpc: '2.0', id: 16, result: {
      structuredContent: result, content: [{ type: 'text', text: JSON.stringify(result) }],
    } };
    await expect(harness.acceptanceCheck(context, 'script-only', 'result-validation',
      () => harness.assertExpectedToolResult(response, 16, true, 'script-only profile'))).rejects.toThrow();
    expect(context.check).toMatchObject({ reason: 'result-mismatch', response: {
      idMatches: true, structuredStatus: 'ok', contentMatches: true,
    } });
    expect(JSON.stringify([context, jest.mocked(console.log).mock.calls])).not.toContain(sentinel);
  });
});
