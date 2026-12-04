// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());
jest.mock('./docker-manager', () => ({ stopContainers: jest.fn(), cleanup: jest.fn() }));
jest.mock('./host-iptables', () => ({ cleanupHostIptables: jest.fn() }));
jest.mock('./enclave/manager', () => ({ teardownEnclaves: jest.fn() }));
jest.mock('./commands/main-action-audit', () => ({ getResolvedConfigSnapshot: jest.fn() }));
jest.mock('../containers/api-proxy/http-client', () => ({ proxyAgent: null }));

import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import Ajv from 'ajv';
import schema from './fixtures/unified-session.schema.json';
import {
  beginSessionArtifact, clearSessionArtifactDiscovery, publishSessionArtifactPath,
  writeSessionArtifact, SESSION_ARTIFACT_NAME,
} from './session-artifact';
import { preserveCleanupArtifacts } from './artifact-preservation';
import { preservedArtifactDirectory } from './log-paths';
import { resolveEnclavePaths } from './enclave/paths';
import { teardownInfrastructure } from './commands/cleanup/infrastructure-teardown';
import { stopContainers, cleanup } from './docker-manager';
import { teardownEnclaves } from './enclave/manager';
import type { WrapperConfig } from './types';

const validateFragment = new Ajv({ strict: false }).compile({
  type: 'array', items: schema.items, definitions: schema.definitions,
});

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
    jest.replaceProperty(process, 'env', { ...process.env });
    delete process.env.GITHUB_ENV;
    delete process.env.AWF_SESSION_ARTIFACT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-native-session-'));
    workDir = path.join(root, `awf-${path.basename(root)}`);
    fs.mkdirSync(workDir);
  });

  afterEach(() => {
    jest.restoreAllMocks();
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
    expect({ valid: validateFragment(events), errors: validateFragment.errors })
      .toEqual({ valid: true, errors: null });
    expect(validateFragment([{ ...events[1], data: { input_tokens: 1 } }])).toBe(false);
    expect(validateFragment([{ type: events[1].type, data: events[1].data }])).toBe(false);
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

  it('collects actual proxy routing inventory rather than the pricing-only snapshot', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { buildModelsJson, writeModelsJson } = require('../containers/api-proxy/model-discovery');
    const proxy = path.join(workDir, 'api-proxy-logs');
    process.env.AWF_TOKEN_LOG_DIR = proxy;
    const adapters = [{
      name: 'copilot',
      getReflectionInfo: () => ({ configured: true, models_cache_key: 'copilot' }),
      isEnabled: () => true,
      getTargetHost: () => 'api.githubcopilot.com',
    }];
    const cachedModels = { copilot: ['fixture-model'] };
    const payload = buildModelsJson(adapters, cachedModels, null, {}, {
      modelsFetchComplete: true,
      routingModelMetadata: { copilot: [{
        id: 'fixture-model', supportedEndpoints: ['/responses'],
        supportedReasoningEfforts: ['low', 'high'],
        capabilities: { limits: { max_context_window_tokens: 123456 }, private: 'PRIVATE' },
      }] },
    });
    writeModelsJson(adapters, cachedModels, null, proxy, payload);
    const events = read(writeSessionArtifact({ workDir }));
    const inventory = events.find(event => event.type === 'model.inventory');
    expect(inventory).toMatchObject({
      provenance: { path: 'api-proxy-logs/models.json' },
      data: { modelsFetchComplete: true, endpoints: expect.arrayContaining([expect.objectContaining({
        provider: 'copilot', models: ['fixture-model'], routingModels: [{
          modelId: 'fixture-model', supportedEndpoints: ['/responses'],
          supportedReasoningEfforts: ['low', 'high'], contextWindowTokens: 123456,
        }],
      })]) },
    });
    expect(JSON.stringify(inventory)).not.toContain('PRIVATE');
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

  it('uses the runner path with a daemon-only prefix and configured token subdirectory', () => {
    const logs = path.join(root, 'translated');
    const configured = logs;
    extraCleanup.push(logs);
    write(path.join(logs, 'api-proxy-logs', 'custom'), 'token-usage.jsonl', usage());
    const file = writeSessionArtifact({
      workDir, proxyLogsDir: configured, dockerHostPathPrefix: root,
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
    tokens[0].timestamp = undefined as unknown as string;
    tokens[3].timestamp = undefined as unknown as string;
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
    expect(writeSessionArtifact({ workDir, proxyLogsDir: logs })).toBeUndefined();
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
    const events = read(file);
    expect(events).toEqual([]);
    expect(validateFragment(events)).toBe(true);
    expect(fs.readFileSync(file!, 'utf8')).toBe('');
  });

  it('withholds the fragment for oversized sources without allocating their advertised size', () => {
    const logs = path.join(root, 'logs');
    const source = write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', '');
    const fd = fs.openSync(source, 'r+');
    try { fs.ftruncateSync(fd, 33 * 1024 * 1024); } finally { fs.closeSync(fd); }
    expect(writeSessionArtifact({ workDir, proxyLogsDir: logs })).toBeUndefined();
  });

  it('withholds the fragment for an oversized JSONL record', () => {
    const logs = path.join(root, 'logs');
    write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', `${'x'.repeat(1024 * 1024 + 1)}\n`);
    expect(writeSessionArtifact({ workDir, proxyLogsDir: logs })).toBeUndefined();
  });

  it('withholds the fragment when a source is truncated during collection', () => {
    const logs = path.join(root, 'logs');
    write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', usage());
    const readSpy = jest.spyOn(fs, 'readSync').mockReturnValueOnce(0);
    try {
      expect(writeSessionArtifact({ workDir, proxyLogsDir: logs })).toBeUndefined();
    } finally { readSpy.mockRestore(); }
  });

  it('withholds the fragment when a source changes size after it is read', () => {
    const logs = path.join(root, 'logs');
    const file = write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', usage());
    const inode = fs.statSync(file).ino;
    const originalFstat = fs.fstatSync;
    let observations = 0;
    const statSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const stat = originalFstat(fd);
      if (stat.ino === inode && ++observations === 2) stat.size = 0;
      return stat;
    });
    try {
      expect(writeSessionArtifact({ workDir, proxyLogsDir: logs })).toBeUndefined();
    } finally { statSpy.mockRestore(); }
  });

  it('falls back to access.log when audit contains no normalized events', () => {
    const logs = path.join(root, 'logs');
    write(logs, 'audit.jsonl', 'not-json\n');
    write(logs, 'access.log', '1761074374.646 172.30.0.20:1 example.com:443 1.1.1.1:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT example.com:443 "-"\n');
    expect(read(writeSessionArtifact({ workDir, proxyLogsDir: logs }))[0].provenance.path).toBe('access.log');
  });

  it('honors the execution component as the provenance phase', () => {
    const logs = path.join(root, 'logs');
    write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', usage());
    const previous = process.env.GH_AW_AWF_EXECUTION_COMPONENT;
    process.env.GH_AW_AWF_EXECUTION_COMPONENT = 'detection';
    try {
      expect(read(writeSessionArtifact({ workDir, proxyLogsDir: logs }))[0].provenance.phase).toBe('detection');
    } finally {
      if (previous === undefined) delete process.env.GH_AW_AWF_EXECUTION_COMPONENT;
      else process.env.GH_AW_AWF_EXECUTION_COMPONENT = previous;
    }
  });

  it('requires durable proxy metadata when the proxy is enabled', () => {
    const logs = path.join(root, 'logs');
    write(path.join(logs, 'api-proxy-logs'), 'proxy.log', { event: 'timeout_steering' });
    expect(writeSessionArtifact({ workDir, proxyLogsDir: logs, enableApiProxy: true })).toBeUndefined();
  });

  it('withholds the fragment when the proxy reports metadata overflow', () => {
    const logs = path.join(root, 'logs');
    const proxy = path.join(logs, 'api-proxy-logs');
    write(proxy, 'proxy-events.jsonl', { event: 'timeout_steering', trigger: 'little_left' });
    write(proxy, 'proxy-events.overflow', '');
    expect(writeSessionArtifact({ workDir, proxyLogsDir: logs, enableApiProxy: true })).toBeUndefined();
  });

  it('withholds the fragment for an in-band proxy metadata failure marker', () => {
    const logs = path.join(root, 'logs');
    write(path.join(logs, 'api-proxy-logs'), 'proxy-events.jsonl',
      `${JSON.stringify({ event: 'proxy_events_incomplete', reason: 'write_error' })}\n`);
    expect(writeSessionArtifact({ workDir, proxyLogsDir: logs, enableApiProxy: true })).toBeUndefined();
  });

  it('withholds the fragment for a stdout failure marker even when durable metadata exists', () => {
    const logs = path.join(root, 'logs');
    const proxy = path.join(logs, 'api-proxy-logs');
    write(proxy, 'proxy-events.jsonl', { event: 'timeout_steering', trigger: 'little_left' });
    write(proxy, 'proxy.log', { event: 'proxy_events_incomplete', reason: 'write_error' });
    expect(writeSessionArtifact({ workDir, proxyLogsDir: logs, enableApiProxy: true })).toBeUndefined();
  });

  it.each(['token_log_error', 'token_log_init_error'])(
    'withholds the fragment when the proxy reports %s', event => {
      const logs = path.join(root, 'logs');
      write(path.join(logs, 'api-proxy-logs'), 'proxy-events.jsonl', { event });
      expect(writeSessionArtifact({ workDir, proxyLogsDir: logs, enableApiProxy: true })).toBeUndefined();
    });

  it('withholds collection for overlapping runs sharing a log directory', () => {
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const first = { workDir, proxyLogsDir: logs };
    const second = { workDir, proxyLogsDir: logs };
    beginSessionArtifact(first);
    beginSessionArtifact(second);
    expect(writeSessionArtifact(second)).toBeUndefined();
    expect(writeSessionArtifact(first)).toBeUndefined();
  });

  it('keeps the original baseline and lock when startup initialization is retried', () => {
    const logs = path.join(root, 'logs');
    const proxy = path.join(logs, 'api-proxy-logs');
    const tokens = write(proxy, 'token-usage.jsonl', usage('old'));
    const config = { workDir, proxyLogsDir: logs };
    beginSessionArtifact(config);
    fs.appendFileSync(tokens, `${JSON.stringify(usage('new'))}\n`);
    beginSessionArtifact(config);
    expect(read(writeSessionArtifact(config)).map(event => event.data.requestId)).toEqual(['new']);
  });

  it('publishes unique run-scoped fragments containing only newly appended evidence', () => {
    const logs = path.join(root, 'logs');
    const proxy = path.join(logs, 'api-proxy-logs');
    const tokens = write(proxy, 'token-usage.jsonl', usage('old'));
    const first = { workDir, proxyLogsDir: logs };
    beginSessionArtifact(first);
    fs.appendFileSync(tokens, `${JSON.stringify(usage('first'))}\n`);
    const file1 = writeSessionArtifact(first);
    expect(read(file1).map(event => event.data.requestId)).toEqual(['first']);
    const second = { workDir, proxyLogsDir: logs };
    beginSessionArtifact(second);
    fs.appendFileSync(tokens, `${JSON.stringify(usage('second'))}\n`);
    const file2 = writeSessionArtifact(second);
    expect(file2).not.toBe(file1);
    expect(read(file2).map(event => event.data.requestId)).toEqual(['second']);
    expect(read(file1).map(event => event.data.requestId)).toEqual(['first']);
  });

  it('clears stale discovery and exports only the current run path', () => {
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const envFile = write(root, 'github-env', '');
    const previousEnv = process.env.GITHUB_ENV;
    const previousArtifact = process.env.AWF_SESSION_ARTIFACT;
    process.env.GITHUB_ENV = envFile;
    process.env.AWF_SESSION_ARTIFACT = 'stale';
    try {
      const config = { workDir, proxyLogsDir: logs };
      beginSessionArtifact(config);
      expect(process.env.AWF_SESSION_ARTIFACT).toBeUndefined();
      const file = writeSessionArtifact(config);
      publishSessionArtifactPath(config);
      expect(fs.readFileSync(envFile, 'utf8'))
        .toBe(`AWF_SESSION_ARTIFACT=\nAWF_SESSION_ARTIFACT=${file}\n`);
    } finally {
      if (previousEnv === undefined) delete process.env.GITHUB_ENV;
      else process.env.GITHUB_ENV = previousEnv;
      if (previousArtifact === undefined) delete process.env.AWF_SESSION_ARTIFACT;
      else process.env.AWF_SESSION_ARTIFACT = previousArtifact;
    }
  });

  it('exports discovery only after successful preservation of the same file', () => {
    const logs = path.join(workDir, 'squid-logs');
    fs.mkdirSync(logs);
    const envFile = write(root, 'github-env', '');
    const previousEnv = process.env.GITHUB_ENV;
    process.env.GITHUB_ENV = envFile;
    const config = { workDir };
    const preserved = preservedArtifactDirectory(workDir, 'squid-logs');
    extraCleanup.push(preserved);
    try {
      beginSessionArtifact(config);
      const file = writeSessionArtifact(config)!;
      publishSessionArtifactPath(config);
      expect(fs.readFileSync(envFile, 'utf8')).toBe('AWF_SESSION_ARTIFACT=\n');
      fs.renameSync(logs, preserved);
      publishSessionArtifactPath(config);
      expect(fs.readFileSync(envFile, 'utf8'))
        .toBe(`AWF_SESSION_ARTIFACT=\nAWF_SESSION_ARTIFACT=${path.join(preserved, path.basename(file))}\n`);
    } finally {
      if (previousEnv === undefined) delete process.env.GITHUB_ENV;
      else process.env.GITHUB_ENV = previousEnv;
    }
  });

  it('does not follow a symlink or hardlink supplied as GITHUB_ENV', () => {
    const target = write(root, 'target-env', 'unchanged');
    const symlink = path.join(root, 'env-symlink');
    const hardlink = path.join(root, 'env-hardlink');
    fs.symlinkSync(target, symlink);
    fs.linkSync(target, hardlink);
    const previousEnv = process.env.GITHUB_ENV;
    const previousArtifact = process.env.AWF_SESSION_ARTIFACT;
    try {
      for (const file of [symlink, hardlink]) {
        process.env.GITHUB_ENV = file;
        process.env.AWF_SESSION_ARTIFACT = 'stale';
        expect(clearSessionArtifactDiscovery()).toBe(false);
        expect(process.env.AWF_SESSION_ARTIFACT).toBeUndefined();
        expect(fs.readFileSync(target, 'utf8')).toBe('unchanged');
      }
    } finally {
      if (previousEnv === undefined) delete process.env.GITHUB_ENV;
      else process.env.GITHUB_ENV = previousEnv;
      if (previousArtifact === undefined) delete process.env.AWF_SESSION_ARTIFACT;
      else process.env.AWF_SESSION_ARTIFACT = previousArtifact;
    }
  });

  it.each([
    [1001, 1001, 1001, true],
    [1001, 0, 0, true],
    [1001, 1001, 0, true],
    [1001, 0, 1001, true],
    [1001, 1002, 1001, false],
    [1001, 1001, 1002, false],
    [0, 1001, 0, false],
    [0, 0, 1001, false],
  ])('checks GITHUB_ENV ownership for euid %i, directory %i, file %i', (uid, directoryUid, fileUid, allowed) => {
    const envFile = write(root, 'github-env', 'unchanged');
    const previousEnv = process.env.GITHUB_ENV;
    const previousArtifact = process.env.AWF_SESSION_ARTIFACT;
    const realFstat = fs.fstatSync;
    const uidSpy = jest.spyOn(process, 'geteuid').mockReturnValue(uid);
    const statSpy = jest.spyOn(fs, 'fstatSync').mockImplementation(fd => {
      const stat = realFstat(fd);
      return Object.assign(stat, { uid: stat.isDirectory() ? directoryUid : fileUid });
    });
    process.env.GITHUB_ENV = envFile;
    try {
      expect(clearSessionArtifactDiscovery()).toBe(allowed);
      expect(fs.readFileSync(envFile, 'utf8'))
        .toBe(allowed ? 'unchangedAWF_SESSION_ARTIFACT=\n' : 'unchanged');
    } finally {
      statSpy.mockRestore();
      uidSpy.mockRestore();
      if (previousEnv === undefined) delete process.env.GITHUB_ENV;
      else process.env.GITHUB_ENV = previousEnv;
      if (previousArtifact === undefined) delete process.env.AWF_SESSION_ARTIFACT;
      else process.env.AWF_SESSION_ARTIFACT = previousArtifact;
    }
  });

  it('does not remove a replacement lock file during failed collection', () => {
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const config = { workDir, proxyLogsDir: logs };
    beginSessionArtifact(config);
    const lock = path.join(logs, '.awf-session-collection.lock');
    fs.unlinkSync(lock);
    fs.writeFileSync(lock, 'unrelated');
    expect(writeSessionArtifact(config)).toBeUndefined();
    expect(fs.readFileSync(lock, 'utf8')).toBe('unrelated');
  });

  it('withholds and releases the lock when lock verification fails', () => {
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const config = { workDir, proxyLogsDir: logs };
    beginSessionArtifact(config);
    const readSpy = jest.spyOn(fs, 'readSync').mockImplementation(() => { throw new Error('read failed'); });
    try {
      expect(writeSessionArtifact(config)).toBeUndefined();
      expect(fs.existsSync(path.join(logs, '.awf-session-collection.lock'))).toBe(false);
    } finally { readSpy.mockRestore(); }
  });

  it('does not modify an unrelated hard-linked lock on initialization', () => {
    const logs = path.join(root, 'logs');
    fs.mkdirSync(logs);
    const contents = '11111111-1111-4111-8111-111111111111';
    const target = write(root, 'lock-target', contents);
    const lock = path.join(logs, '.awf-session-collection.lock');
    fs.linkSync(target, lock);
    const config = { workDir, proxyLogsDir: logs };
    beginSessionArtifact(config);
    expect(writeSessionArtifact(config)).toBeUndefined();
    expect(fs.readFileSync(target, 'utf8')).toBe(contents);
    expect(fs.existsSync(lock)).toBe(true);
  });

  it('withholds collection when an existing log is replaced or truncated', () => {
    const logs = path.join(root, 'logs');
    const file = write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', usage('old'));
    const config = { workDir, proxyLogsDir: logs };
    beginSessionArtifact(config);
    fs.writeFileSync(file, `${JSON.stringify(usage('new'))}\n`);
    expect(writeSessionArtifact(config)).toBeUndefined();
  });

  it.each([
    [true, true, 'api-proxy-logs/models.json', 'new-models'],
    [false, true, 'awf-reflect.json', 'new-reflect'],
    [false, false, undefined, undefined],
  ])('prefers fresh model inventory or falls back to fresh reflection (models=%s, reflect=%s)',
    (updateModels, updateReflect, expectedPath, expectedModel) => {
      const logs = path.join(root, 'logs');
      const proxy = path.join(logs, 'api-proxy-logs');
      const inventory = (model: string) => ({ endpoints: [{ provider: 'openai', models: [model] }] });
      write(proxy, 'models.json', inventory('old-models'));
      write(logs, 'awf-reflect.json', inventory('old-reflect'));
      const config = { workDir, proxyLogsDir: logs };
      beginSessionArtifact(config);
      if (updateModels) write(proxy, 'models.json', inventory('new-models'));
      if (updateReflect) write(logs, 'awf-reflect.json', inventory('new-reflect'));
      const events = read(writeSessionArtifact(config)).filter(event => event.type === 'model.inventory');
      if (!expectedPath) {
        expect(events).toEqual([]);
      } else {
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({
          provenance: { path: expectedPath },
          data: { endpoints: [{ provider: 'openai', models: [expectedModel] }] },
        });
      }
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
    'excludes private enclave proxy evidence during %s teardown (keep=%s)',
    async (containerRuntime, keepContainers) => {
      const logs = path.join(root, 'logs');
      fs.mkdirSync(logs);
      const privateLogs = resolveEnclavePaths(workDir).apiProxyLogsDir;
      extraCleanup.push(path.dirname(privateLogs));
      const config = {
        workDir, proxyLogsDir: logs, keepContainers, containerRuntime,
      } as WrapperConfig;
      beginSessionArtifact(config);
      let sessionFile: string | undefined;
      jest.mocked(stopContainers).mockImplementation(async () => {
        write(path.join(logs, 'api-proxy-logs'), 'token-usage.jsonl', usage('primary'));
        write(privateLogs, 'token-usage.jsonl', usage('enclave'));
        write(privateLogs, 'enclave-proxy-events.jsonl', { schemaVersion: 1, origin: 'upstream', status: 503 });
      });
      jest.mocked(teardownEnclaves).mockImplementation(async () => {
        sessionFile = fs.readdirSync(logs).filter(name => /^awf-session-.*\.jsonl$/.test(name))
          .map(name => path.join(logs, name))[0];
        const events = read(sessionFile);
        expect(events.filter(event => event.type === 'firewall.token_usage')).toHaveLength(1);
        expect(events.some(event => event.provenance.component === 'enclave-proxy')).toBe(false);
        fs.rmSync(path.dirname(privateLogs), { recursive: true, force: true });
      });
      await teardownInfrastructure(config, true, () => false, false);
      expect(teardownEnclaves).toHaveBeenCalled();
      if (keepContainers) expect(cleanup).not.toHaveBeenCalled();
      else expect(cleanup).toHaveBeenCalled();
      expect(read(sessionFile).some(event => event.provenance.component === 'enclave-proxy')).toBe(false);
    },
  );
});
