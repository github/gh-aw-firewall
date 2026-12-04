// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());
jest.mock('./docker-manager', () => ({ stopContainers: jest.fn(), cleanup: jest.fn() }));
jest.mock('./host-iptables', () => ({ cleanupHostIptables: jest.fn() }));
jest.mock('./enclave/manager', () => ({ teardownEnclaves: jest.fn() }));
jest.mock('./commands/main-action-audit', () => ({ getResolvedConfigSnapshot: jest.fn() }));

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import Ajv from 'ajv';
import schema from './fixtures/unified-session.schema.json';
import { writeSessionArtifact, SESSION_ARTIFACT_NAME } from './session-artifact';
import { preserveCleanupArtifacts } from './artifact-preservation';
import { preservedArtifactDirectory } from './log-paths';
import { resolveEnclavePaths } from './enclave/paths';
import { teardownInfrastructure } from './commands/cleanup/infrastructure-teardown';
import { stopContainers, cleanup } from './docker-manager';
import { teardownEnclaves } from './enclave/manager';
import type { WrapperConfig } from './types';

describe('native AWF session artifact', () => {
  let root: string;
  let workDir: string;
  const extraCleanup: string[] = [];
  const timestamp = '2026-11-30T12:00:00.000Z';

  function write(directory: string, name: string, value: unknown): string {
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : `${JSON.stringify(value)}\n`);
    return file;
  }

  function usage(requestId = '9007199254740993', clock: string | undefined = timestamp) {
    return {
      event: 'token_usage', timestamp: clock, request_id: requestId,
      provider: 'copilot', model: 'gpt-test', path: '/chat/completions',
      input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, cache_write_tokens: 0,
    };
  }

  function read(file: string | undefined) {
    expect(file).toBeDefined();
    const contents = fs.readFileSync(file!, 'utf8');
    expect(contents.endsWith('\n') || contents === '').toBe(true);
    expect(contents).not.toContain('\n\n');
    return contents.trim() ? contents.trimEnd().split('\n').map(line => JSON.parse(line)) : [];
  }

  beforeEach(() => {
    jest.clearAllMocks();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-native-session-'));
    workDir = path.join(root, `awf-${path.basename(root)}`);
    fs.mkdirSync(workDir);
  });

  afterEach(() => {
    for (const directory of [root, ...extraCleanup.splice(0)]) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('writes compact, private-data-free evidence and preserves existing artifacts', () => {
    const logs = path.join(workDir, 'squid-logs');
    const proxy = path.join(workDir, 'api-proxy-logs');
    const raw = '1761074374.646 172.30.0.20:39748 api.github.com:443 140.82.114.22:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT api.github.com:443 "private-agent"\n';
    write(logs, 'access.log', raw);
    const token = write(proxy, 'token-usage.jsonl', {
      ...usage(), prompt: 'PRIVATE-PROMPT', response_body: 'PRIVATE-RESPONSE',
    });

    const file = writeSessionArtifact({ workDir });
    const events = read(file);
    const validate = new Ajv({ strict: false }).compile(schema);
    expect({ valid: validate(events), errors: validate.errors }).toEqual({ valid: true, errors: null });
    expect(events.map(event => event.type)).toEqual(['firewall.http_access', 'firewall.token_usage']);
    expect(events[1].data.requestId).toBe('9007199254740993');
    expect(events[1].provenance).toEqual({
      component: 'api-proxy', phase: 'agent', path: 'api-proxy-logs/token-usage.jsonl', index: 0,
    });
    expect(fs.readFileSync(file!, 'utf8')).not.toMatch(/PRIVATE|private-agent/);
    expect(fs.readFileSync(path.join(logs, 'access.log'), 'utf8')).toBe(raw);
    expect(JSON.parse(fs.readFileSync(token, 'utf8')).prompt).toBe('PRIVATE-PROMPT');
    expect(events.some(event => event.type === 'session.format')).toBe(false);
    expect(fs.statSync(file!).mode & 0o777).toBe(0o644);

    const preserved = preservedArtifactDirectory(workDir, 'squid-logs');
    extraCleanup.push(preserved, preservedArtifactDirectory(workDir, 'api-proxy-logs'));
    preserveCleanupArtifacts(workDir);
    expect(read(path.join(preserved, SESSION_ARTIFACT_NAME))).toEqual(events);
  });

  it('prefers structured Squid and dedicated routing/error files without duplicate events', () => {
    const logs = path.join(root, 'logs');
    write(logs, 'audit.jsonl', {
      event: 'http_access', timestamp, host: 'github.com', method: 'CONNECT', status: 200, decision: 'TCP_TUNNEL',
    });
    write(logs, 'access.log', '1761074374.646 172.30.0.20:1 duplicate.example:443 1.1.1.1:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT duplicate.example:443 "-"\n');
    const routing = { event: 'model_routing', timestamp, stage: 'selection', selected_model: 'gpt-test' };
    const error = { event: 'UPSTREAM_ERROR_RESPONSE', timestamp, status: 503, error_code: 'unavailable' };
    write(path.join(logs, 'api-proxy-logs'), 'model-routing.jsonl', routing);
    write(path.join(logs, 'api-proxy-logs'), 'upstream-errors.jsonl', error);
    write(path.join(logs, 'api-proxy-logs'), 'proxy.log',
      `${JSON.stringify(routing)}\n${JSON.stringify({ ...error, event: 'upstream_error_response' })}\n`);

    const events = read(writeSessionArtifact({ workDir, proxyLogsDir: logs }));
    expect(events.map(event => event.type)).toEqual([
      'firewall.http_access', 'firewall.model_routing', 'firewall.upstream_error',
    ]);
    expect(events[0].provenance.path).toBe('audit.jsonl');
    expect(JSON.stringify(events)).not.toContain('duplicate.example');
  });

  it('uses the translated runner path and configured token subdirectory', () => {
    const configured = `/var/tmp/${path.basename(root)}`;
    const logs = path.join('/tmp', configured);
    extraCleanup.push(logs);
    write(path.join(logs, 'api-proxy-logs', 'custom'), 'token-usage.jsonl', usage());
    const file = writeSessionArtifact({
      workDir, proxyLogsDir: configured, dockerHostPathPrefix: '/tmp',
      tokenLogDir: '/var/log/api-proxy/custom',
    });
    expect(file).toBe(path.join(logs, SESSION_ARTIFACT_NAME));
    expect(read(file)[0].provenance.path).toBe('api-proxy-logs/custom/token-usage.jsonl');
  });

  it('accepts a configured log directory with a trailing slash', () => {
    const logs = path.join(root, 'logs');
    write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', usage());
    const file = writeSessionArtifact({ workDir, proxyLogsDir: `${logs}/` });
    expect(file).toBe(path.join(logs, SESSION_ARTIFACT_NAME));
    expect(read(file)).toHaveLength(1);
  });

  it('collects actual durable API-proxy steering after console output is gone', () => {
    const logs = path.join(root, 'logs');
    const proxy = path.join(logs, 'api-proxy-logs');
    const previous = process.env.AWF_TOKEN_LOG_DIR;
    process.env.AWF_TOKEN_LOG_DIR = proxy;
    const stdout = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { logRequest } = require('../containers/api-proxy/logging');
      logRequest('info', 'timeout_steering', {
        request_id: 'request-1', trigger: 'little_left', threshold: null, message: 'PRIVATE',
      });
    } finally {
      stdout.mockRestore();
      if (previous === undefined) delete process.env.AWF_TOKEN_LOG_DIR;
      else process.env.AWF_TOKEN_LOG_DIR = previous;
    }
    expect(fs.existsSync(path.join(proxy, 'proxy.log'))).toBe(false);
    const events = read(writeSessionArtifact({ workDir, proxyLogsDir: logs }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'firewall.steering',
      data: { event: 'timeout_steering', trigger: 'little_left', threshold: null },
      provenance: { path: 'api-proxy-logs/proxy-events.jsonl' },
    });
    expect(JSON.stringify(events)).not.toContain('PRIVATE');
  });

  it('still collects proxy events when token logs are outside the mounted log directory', () => {
    const logs = path.join(root, 'logs');
    write(path.join(logs, 'api-proxy-logs'), 'proxy.log', {
      event: 'timeout_steering', trigger: 'little_left', threshold: null, level: 'info',
    });
    const events = read(writeSessionArtifact({
      workDir, proxyLogsDir: logs, tokenLogDir: '/outside-the-mounted-log-directory',
    }));
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('firewall.steering');
  });

  it('orders clocks without reversing source-local order or inventing missing clocks', () => {
    const logs = path.join(root, 'logs');
    const tokens = [
      usage('before', undefined), usage('late', '2026-11-30T12:00:02.000000002Z'),
      usage('regression', '2026-11-30T12:00:01.000Z'), usage('after', undefined),
    ];
    // Explicit deletion is needed because the helper's default clock is intentional.
    delete tokens[0].timestamp;
    delete tokens[3].timestamp;
    write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl',
      tokens.map(value => JSON.stringify(value)).join('\n') + '\n');
    write(logs, 'audit.jsonl', {
      event: 'http_access', timestamp: '2026-11-30T12:00:02.000000001Z',
      host: 'github.com', method: 'CONNECT', status: 200,
    });
    const events = read(writeSessionArtifact({ workDir, proxyLogsDir: logs }));
    expect(events.map(event => event.data.requestId ?? event.type)).toEqual([
      'firewall.http_access', 'before', 'late', 'regression', 'after',
    ]);
    expect(events[1]).not.toHaveProperty('timestamp');
    expect(events[4]).not.toHaveProperty('timestamp');
    expect(events[3].timestamp).toBe('2026-11-30T12:00:01.000Z');
    expect(events.slice(1).map(event => event.provenance.index)).toEqual([0, 1, 2, 3]);
  });

  it('ignores malformed records without leaving gaps in normalized source indexes', () => {
    const logs = path.join(root, 'logs');
    write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl',
      `not-json\nnull\n${JSON.stringify(usage())}\n${JSON.stringify(usage('second'))}\n`);
    expect(read(writeSessionArtifact({ workDir, proxyLogsDir: logs })).map(event => event.provenance.index))
      .toEqual([0, 1]);
  });

  it('does not follow input symlinks, hardlinks, FIFOs or symlinked ancestors', () => {
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const outside = write(root, 'outside', usage());
    fs.symlinkSync(outside, path.join(logs, 'audit.jsonl'));
    const proxy = path.join(logs, 'api-proxy-logs');
    fs.mkdirSync(proxy);
    fs.linkSync(outside, path.join(proxy, 'token-usage.jsonl'));
    execFileSync('mkfifo', [path.join(proxy, 'models.json')]);
    expect(read(writeSessionArtifact({ workDir, proxyLogsDir: logs }))).toEqual([]);
    fs.symlinkSync(logs, path.join(root, 'alias'));
    expect(writeSessionArtifact({ workDir, proxyLogsDir: path.join(root, 'alias') })).toBeUndefined();
    expect(fs.readFileSync(outside, 'utf8')).toContain('token_usage');
  });

  it('refuses preexisting output files, including links, without truncating them', () => {
    const logs = path.join(root, 'logs');
    const outside = write(root, 'outside', 'DO NOT OVERWRITE');
    fs.mkdirSync(logs);
    fs.symlinkSync(outside, path.join(logs, SESSION_ARTIFACT_NAME));
    expect(writeSessionArtifact({ workDir, proxyLogsDir: logs })).toBeUndefined();
    expect(fs.readFileSync(outside, 'utf8')).toBe('DO NOT OVERWRITE');
  });

  it('emits an empty source fragment without fabricating a header or timestamps', () => {
    const file = writeSessionArtifact({ workDir });
    expect(read(file)).toEqual([]);
    expect(fs.readFileSync(file!, 'utf8')).toBe('');
  });

  it('skips oversized sources without allocating their advertised size', () => {
    const logs = path.join(root, 'logs');
    const source = write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', '');
    const fd = fs.openSync(source, 'r+');
    try { fs.ftruncateSync(fd, 33 * 1024 * 1024); } finally { fs.closeSync(fd); }
    expect(read(writeSessionArtifact({ workDir, proxyLogsDir: logs }))).toEqual([]);
  });

  it('projects private routing completion without exporting the staged conversation', () => {
    const output = path.join(root, 'routing-output');
    write(output, 'selection.json', {
      schema: 'awf-routing-selection/v1', wire_model: 'gpt-test',
      endpoint: '/responses', choice: { model: 'gpt-test', effort: 'high' },
      routeOptions: { conversation: 'PRIVATE' },
    });
    write(output, 'complete.json', { schema: 'awf-routing-complete/v1' });
    const events = read(writeSessionArtifact({
      workDir,
      modelRoutingBootstrap: { outputDir: output } as WrapperConfig['modelRoutingBootstrap'],
    }));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: 'model_routing.outcome',
      data: { status: 'completed', wireModel: 'gpt-test', selectedEndpoint: '/responses', effort: 'high' },
    });
    expect(events[0]).not.toHaveProperty('timestamp');
    expect(JSON.stringify(events)).not.toContain('PRIVATE');
  });

  it.each([
    ['runc', false], ['cloud-hypervisor', false], ['runc', true],
  ] as const)(
    'captures %s and private enclave proxy evidence before teardown (keep=%s)',
    async (containerRuntime, keepContainers) => {
      const logs = path.join(root, 'logs');
      fs.mkdirSync(logs);
      const privateLogs = resolveEnclavePaths(workDir).apiProxyLogsDir;
      extraCleanup.push(path.dirname(privateLogs));
      jest.mocked(stopContainers).mockImplementation(async () => {
        write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', usage('primary'));
        write(privateLogs, 'token-usage.jsonl', usage('enclave'));
        write(privateLogs, 'enclave-proxy-events.jsonl', { schemaVersion: 1, origin: 'upstream', status: 503 });
      });
      jest.mocked(teardownEnclaves).mockImplementation(async () => {
        const events = read(path.join(logs, SESSION_ARTIFACT_NAME));
        expect(events.filter(event => event.type === 'firewall.token_usage')).toHaveLength(2);
        expect(events.some(event => event.provenance.component === 'enclave-proxy')).toBe(true);
        fs.rmSync(path.dirname(privateLogs), { recursive: true, force: true });
      });
      const config = {
        workDir, proxyLogsDir: logs, keepContainers, containerRuntime,
      } as WrapperConfig;
      await teardownInfrastructure(config, true, () => false, false);
      expect(teardownEnclaves).toHaveBeenCalled();
      if (keepContainers) expect(cleanup).not.toHaveBeenCalled();
      else expect(cleanup).toHaveBeenCalled();
      expect(read(path.join(logs, SESSION_ARTIFACT_NAME)).some(event => event.provenance.component === 'enclave-proxy'))
        .toBe(true);
    },
  );
});
