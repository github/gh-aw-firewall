import { spawnSync } from 'child_process';
import { entrypoint, events, providerEnv, runHarness } from './agent-entrypoint-harness.test-utils';

describe('enclave agent entrypoint output paths and ownership', () => {
  it.each(['codex', 'claude'])('rejects stdout-only results from %s', engine => {
    const result = runHarness('stdout-only', providerEnv(engine));
    expect(result.exitCode).not.toBe(0);
    expect(result.output).toBe('');
    expect(result.transcript).toContain('result-empty');
  });

  it.each(['codex', 'claude'])('retains strict output bounds and UTF-8 readback for %s', engine => {
    for (const [scenario, exitCode] of [
      ['output-oversized', 34], ['output-invalid-utf8', 35], ['output-missing', 32],
    ] as const) {
      expect(runHarness(scenario, providerEnv(engine)).exitCode).toBe(exitCode);
    }
  });

  it('reads both real output paths and verifies the compatibility link before and after the engine', () => {
    const result = runHarness('output-alias');
    expect(result.exitCode).toBe(0);
    expect(events(result).filter(event => event.event === 'output-verification')).toEqual([
      { event: 'output-verification', stage: 'before-engine', symlink: true, targetMatches: true,
        sameFile: true, contentsMatch: true, directReadable: true, aliasReadable: true,
        directState: 'empty', aliasState: 'empty' },
      { event: 'output-verification', stage: 'after-engine', symlink: true, targetMatches: true,
        sameFile: true, contentsMatch: true, directReadable: true, aliasReadable: true,
        directState: 'within-limit', aliasState: 'within-limit' },
    ]);
    expect(result.transcript).not.toContain('awf-enclave-entrypoint-');
  });

  it.each([
    ['output-alias-wrong', 0, { symlink: true, targetMatches: false, sameFile: false, contentsMatch: false }],
    ['output-alias-regular', 0, { symlink: false, sameFile: false, contentsMatch: true }],
    ['output-alias-broken', 32, { symlink: true, targetMatches: true,
      directReadable: false, aliasReadable: false, directState: 'unavailable', aliasState: 'unavailable' }],
    ['output-alias-empty', 33, { symlink: true, targetMatches: true, sameFile: true,
      contentsMatch: true, directState: 'empty', aliasState: 'empty' }],
  ] as Array<[string, number, Record<string, unknown>]>)(
    'distinguishes %s without substituting the direct path for the required result', (scenario, exitCode, expected) => {
      const result = runHarness(scenario);
      expect(result.exitCode).toBe(exitCode);
      expect(events(result)).toContainEqual(expect.objectContaining({
        event: 'output-verification', stage: 'after-engine', ...expected,
      }));
      expect(result.transcript).not.toContain('awf-enclave-entrypoint-');
    },
  );

  it.each([
    'link-lstat', 'link-readlink',
    ...['direct', 'alias'].flatMap(label => ['open', 'fstat', 'read', 'close'].map(op => `${label}-${op}`)),
  ])('preserves precise nonfatal verification errors for %s', suffix => {
    const operation = `verify-output-${suffix}`;
    const result = runHarness('verify-io', { FAULT_OPERATION: operation, FAULT_ERRNO: '5' });
    expect(result.exitCode).toBe(0);
    expect(events(result)).toContainEqual(expect.objectContaining({
      event: 'operation-error', operation, errno: 5, fatal: false,
    }));
    expect(result.transcript).not.toContain('test-secret-token-value');
    expect(result.transcript).not.toContain('/private/repository/secret-path');
  });

  it('distinguishes a reported probe write from the wrapper actual empty input without accepting stdout', () => {
    const milestones = [
      { stage: 'started', message: 'PRIVATE_PROBE_TEXT' },
      { stage: 'storage-complete', enospcObserved: true },
      { stage: 'cleanup-complete', probeFilesRemoved: true },
      { stage: 'output-write-complete' },
    ];
    const result = runHarness('probe-output-empty', {
      PROBE_MARKER: milestones.map(value => JSON.stringify(value)).join('\n'),
    });
    expect(result.exitCode).toBe(33);
    expect(events(result)).toContainEqual({
      event: 'storage-probe', status: 'captured',
      milestones: milestones.map(({ stage, ...flags }) => stage === 'started' ? { stage } : { stage, ...flags }),
    });
    expect(events(result)).toContainEqual({
      event: 'output-normalization', inputState: 'empty', stdoutState: 'present',
    });
    expect(result.transcript).not.toContain('PRIVATE_PROBE_TEXT');
  });

  it('keeps an early probe milestone separate from a successful result read', () => {
    const result = runHarness('success', { PROBE_MARKER: '{"stage":"started"}\n' });
    expect(result.exitCode).toBe(0);
    expect(events(result)).toContainEqual({
      event: 'storage-probe', status: 'captured', milestones: [{ stage: 'started' }],
    });
    expect(events(result)).toContainEqual({
      event: 'output-normalization', inputState: 'within-limit', stdoutState: 'present',
    });
  });

  it.each([
    ['probe-marker-symlink', {}, 'unsafe'],
    ['probe-marker-directory', {}, 'unsafe'],
    ['success', { PROBE_MARKER: 'x'.repeat(4097) }, 'oversized'],
    ['success', { PROBE_MARKER: '{"stage":"PRIVATE_STAGE"}' }, 'invalid'],
    ['success', { PROBE_MARKER: '{"stage":"started","enospcObserved":"PRIVATE_FLAG"}' }, 'invalid'],
    ['success', { PROBE_MARKER: '{"stage":[]}' }, 'invalid'],
    ['success', { PROBE_MARKER: '{"stage":"output-check-failed","operation":{}}' }, 'invalid'],
    ['success', { PROBE_MARKER: '{"stage":"output-check-failed","operation":"PRIVATE_OPERATION"}' }, 'invalid'],
    ['success', { PROBE_MARKER: '{"stage":"output-check-failed","errno":true}' }, 'invalid'],
    ['success', { PROBE_MARKER: '{"stage":"output-verified","sameFile":"PRIVATE_FLAG"}' }, 'invalid'],
    ['success', { PROBE_MARKER: '{"stage":"started"}\n'.repeat(17) }, 'invalid'],
  ] as Array<[string, Record<string, string>, string]>)(
    'safely reports an unavailable %s marker without changing the result', (scenario, extraEnv, status) => {
      const result = runHarness(scenario, extraEnv);
      expect(result.exitCode).toBe(0);
      expect(events(result)).toContainEqual({ event: 'storage-probe', status, milestones: [] });
      expect(result.transcript).not.toContain('PRIVATE_');
      expect(result.transcript).not.toContain('private prompt sentinel');
    },
  );

  it.each<[string, number, string]>([
    ['stdout-only', 33, 'result-empty'],
    ['output-oversized', 34, 'result-too-large'],
    ['output-invalid-utf8', 35, 'result-invalid-utf8'],
    ['output-whitespace', 36, 'result-whitespace-only'],
    ['output-missing', 32, 'result-read-failed'],
    ['output-directory', 32, 'result-read-failed'],
  ])('distinguishes %s without attempting the final write', (scenario, exitCode, category) => {
    const result = runHarness(scenario);
    const transcript = events(result);
    expect(result.exitCode).toBe(exitCode);
    expect(transcript[transcript.length - 1]).toEqual({ event: 'failure', category });
    expect(transcript).not.toContainEqual(expect.objectContaining({
      stage: 'output-write-attempt',
    }));
    expect(result.transcript).not.toContain('private prompt sentinel');
    expect(result.transcript).not.toContain('test-secret-token-value');
    if (!['output-missing', 'output-directory'].includes(scenario)) {
      expect(transcript).toContainEqual({
        event: 'output-normalization',
        inputState: scenario === 'stdout-only' ? 'empty'
          : scenario === 'output-oversized' ? 'oversized' : 'within-limit',
        stdoutState: 'present',
      });
    }
  });

  it('accepts output exactly at the configured byte limit', () => {
    const result = runHarness('output-at-limit');
    expect(result.exitCode).toBe(0);
    expect(result.output).toBe('true');
  });

  it.each(
    ['output-reset', 'output-read', 'output-write'].flatMap(operation =>
      ['', '-open', '-close'].map(suffix => [operation + suffix, operation])),
  )('identifies the exact failed file operation %s', (operation, phase) => {
    const result = runHarness('injected-io', { FAULT_OPERATION: operation, FAULT_ERRNO: '28' });
    const transcript = events(result);
    expect(result.exitCode).toBe(phase === 'output-reset' ? 37 : phase === 'output-read' ? 32 : 30);
    expect(transcript).toContainEqual(expect.objectContaining({
      event: 'operation-error', operation, errno: 28, category: 'no-space', fatal: true,
    }));
    expect(transcript[transcript.length - 1]).toEqual({
      event: 'failure',
      category: phase === 'output-reset' ? 'result-reset-failed'
        : phase === 'output-read' ? 'result-read-failed' : 'result-write-failed',
    });
    expect(result.transcript).not.toContain('test-secret-token-value');
    expect(result.transcript).not.toContain('/private/repository/secret-path');
  });

  it.each([
    ['task-input-read-open', 11, {}],
    ['schema-input-read', 11, {}],
    ['github-agent-id-read', 10, {
      AWF_ENCLAVE_AGENT_GITHUB_ENABLED: 'true',
      AWF_ENCLAVE_AGENT_GITHUB_PROFILE: 'issues-read-v1',
      AWF_ENCLAVE_AGENT_GITHUB_MCP_URL: 'http://172.31.0.40:8080/mcp/github',
    }],
    ['github-mcp-config-chmod', 10, {
      AWF_ENCLAVE_AGENT_GITHUB_ENABLED: 'true',
      AWF_ENCLAVE_AGENT_GITHUB_PROFILE: 'issues-read-v1',
      AWF_ENCLAVE_AGENT_GITHUB_MCP_URL: 'http://172.31.0.40:8080/mcp/github',
    }],
  ] as Array<[string, number, Record<string, string>]>)(
    'identifies input/configuration file operation %s', (operation, exitCode, extraEnv) => {
      const result = runHarness('injected-io', { FAULT_OPERATION: operation, ...extraEnv });
      expect(result.exitCode).toBe(exitCode);
      expect(events(result)).toContainEqual(expect.objectContaining({
        event: 'operation-error', operation, category: 'io-error',
      }));
      expect(result.transcript).not.toContain('test-secret-token-value');
      expect(result.transcript).not.toContain('/private/repository/secret-path');
    },
  );

  it('records post-engine output ownership, mode, access and size state without result contents', () => {
    const result = runHarness('output-mode');
    expect(events(result)).toContainEqual(expect.objectContaining({
      event: 'output-snapshot', stage: 'after-engine',
      uid: process.getuid!(), gid: process.getgid!(),
      paths: expect.arrayContaining([expect.objectContaining({
        path: 'output-file', type: 'file', uid: process.getuid!(), gid: process.getgid!(),
        mode: 0o640, readable: true, size: 'within-limit',
      })]),
    }));
    expect(result.transcript).not.toContain('"result":"true"');
  });

  it.each(['github-mcp-config-chown', 'runtime-path-ownership-home-directory'])(
    'preserves ownership-operation diagnostics for %s without returning a resource',
    operation => {
      const result = spawnSync('python3', ['-c', String.raw`
import errno, importlib.util, io, json, os
from pathlib import Path
spec = importlib.util.spec_from_file_location("entrypoint", os.environ["ENTRYPOINT"])
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
module.agent_identity = lambda: (65534, 65534)
calls = []
module.os.chown = lambda path, uid, gid: calls.append([str(path), uid, gid])
result = module.chown_runtime_path(Path("/fixture"), os.environ["OPERATION"])
captured = io.StringIO()
module.append_event = lambda event: captured.write(json.dumps(event))
def fail(*args):
    raise OSError(errno.EACCES, "private error detail", "/private/path")
module.os.chown = fail
try:
    module.chown_runtime_path(Path("/fixture"), os.environ["OPERATION"])
except OSError as error:
    failure = error.errno
print(json.dumps({"result": result, "calls": calls, "failure": failure,
                 "transcript": captured.getvalue()}))
`], {
        env: { PATH: process.env.PATH, ENTRYPOINT: entrypoint, OPERATION: operation },
        encoding: 'utf8',
      });
      expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
      const observed = JSON.parse(result.stdout);
      expect(observed).toMatchObject({ result: null, calls: [['/fixture', 65534, 65534]], failure: 13 });
      expect(JSON.parse(observed.transcript)).toMatchObject({
        event: 'operation-error', operation, category: 'permission-denied', errno: 13, fatal: true,
      });
      expect(observed.transcript).not.toContain('private');
    },
  );
});
