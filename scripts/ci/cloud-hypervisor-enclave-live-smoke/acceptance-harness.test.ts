import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { validateSchema, validateValueAgainstSchema } from '../../../src/bounded-execution/finite-schema';
import { harness, harnessPath, implementationSource, root, workflowPath } from './fixtures';

describe('Cloud Hypervisor enclave live acceptance harness', () => {
  it('accepts the four unified profile configurations only with common base lineage and one final enclave rootfs', () => {
    const hash = 'a'.repeat(64);
    const baseId = `sha256:${'b'.repeat(64)}`;
    const image = 'ghcr.io/github/gh-aw-firewall/cloud-hypervisor-guest-base@sha256:abc';
    const source = 'ghcr.io/github/gh-aw-firewall/cloud-hypervisor-enclave@sha256:def';
    const artifacts = {
      directory: '/release', enclaveDirectory: '/release/enclave', tag: 'v1',
      enclaveArtifactEnvironment: {
        AWF_CLOUD_HYPERVISOR_ENCLAVE_ROOTFS: '/release/enclave/enclave-rootfs.ext4',
        AWF_CLOUD_HYPERVISOR_ENCLAVE_SCRIPT_ROOTFS: '/release/enclave/enclave-rootfs.ext4',
        AWF_CLOUD_HYPERVISOR_ENCLAVE_AGENT_ROOTFS: '/release/enclave/enclave-rootfs.ext4',
      },
    };
    const primary = {
      userspace: { baseImage: image, baseImageId: baseId },
      artifacts: { rootfs: { file: 'rootfs.ext4', sha256: 'c'.repeat(64) } },
    };
    const enclave = {
      schemaVersion: 2,
      guestBase: { image, imageId: baseId },
      rootfs: { file: 'enclave-rootfs.ext4', sha256: hash, sourceImage: source, sourceImageDigest: 'd'.repeat(64) },
    };
    const sbom = { packages: [
      { SPDXID: 'SPDXRef-Rootfs', checksums: [{ algorithm: 'SHA256', checksumValue: hash }] },
      { SPDXID: 'SPDXRef-SourceImage', versionInfo: 'd'.repeat(64),
        externalRefs: [{ referenceLocator: source }] },
    ] };
    expect(() => harness.assertUnifiedProfiles(artifacts, primary, enclave, sbom)).not.toThrow();
    const build = fs.readFileSync(path.join(root, 'guest/cloud-hypervisor/build-test-artifacts.sh'), 'utf8');
    const generator = fs.readFileSync(path.join(root, 'guest/cloud-hypervisor/generate-enclave-rootfs-sbom.mjs'), 'utf8');
    expect(build).toContain('"baseImageId": "${guest_base_image_id}"');
    expect(build).toContain('"imageId": "${guest_base_image_id}"');
    expect(build).toContain('"sourceImageDigest": "${enclave_image_digest}"');
    expect(generator).toContain("SPDXID: 'SPDXRef-Rootfs'");
    expect(generator).toContain("SPDXID: 'SPDXRef-SourceImage'");
    expect(generator).toContain("versionInfo: args['source-image-digest']");
    expect(generator).toContain("referenceLocator: args['source-image']");
    expect(() => harness.assertUnifiedProfiles(artifacts, {
      ...primary, userspace: { ...primary.userspace, baseImageId: `sha256:${'e'.repeat(64)}` },
    }, enclave, sbom)).toThrow(/base image/);
    expect(() => harness.assertUnifiedProfiles(artifacts, primary, {
      ...enclave, rootfs: { ...enclave.rootfs, sha256: 'f'.repeat(64) },
    }, sbom)).toThrow(/rootfs metadata/);
    expect(() => harness.assertUnifiedProfiles(artifacts, primary, enclave, {
      ...sbom, packages: [sbom.packages[0], { ...sbom.packages[1], versionInfo: 'e'.repeat(64) }],
    })).toThrow(/rootfs metadata/);
    expect(() => harness.assertUnifiedProfiles({
      ...artifacts, enclaveArtifactEnvironment: {
        ...artifacts.enclaveArtifactEnvironment,
        AWF_CLOUD_HYPERVISOR_ENCLAVE_AGENT_ROOTFS: '/release/enclave/other.ext4',
      },
    }, primary, enclave, sbom)).toThrow(/same final enclave rootfs/);
  });

  it('requires the exact enabled tools per live single-executor and combined profile', () => {
    const listing = (names: string[]) => ({
      result: { tools: names.map((name) => ({ name })) },
    });
    expect(() => harness.assertProfileTools(listing(['enclave_run_script']), 'script-only')).not.toThrow();
    expect(() => harness.assertProfileTools(listing(['enclave_run_agent']), 'agent-only')).not.toThrow();
    expect(() => harness.assertProfileTools(listing(['enclave_run_script', 'enclave_run_agent']), 'combined')).not.toThrow();
    for (const profile of ['script-only', 'agent-only', 'combined']) {
      expect(() => harness.assertProfileTools(listing([]), profile)).toThrow(/configured executors/);
      if (profile !== 'combined') {
        expect(() => harness.assertProfileTools(listing(['enclave_run_script', 'enclave_run_agent']), profile))
          .toThrow(/configured executors/);
      }
    }
    const source = implementationSource('scenarios');
    expect(source).toContain("for (const profile of ['script-only', 'agent-only'])");
    expect(source).toContain("context.writeAwfConfig(context.workDir, context.awfConfigPath, profile)");
    expect(source).toContain("waitForHostGatewayReadiness(context.awf, Date.now() + 150_000, diagnostics)");
    expect(source).toContain("assertExpectedToolResult(response, requestId + 2, context.scriptProbe.expected, 'script-only profile')");
    expect(source).toContain("context.scopedGithubProbe?.expected || context.agentResultValue, 'agent-only profile'");
  });

  it('requires the package-matched release assets, never development artifacts', () => {
    expect(() => harness.assertReleaseAssets(harness.RELEASE_ASSETS, harness.RELEASE_ASSETS))
      .not.toThrow();
    const compressedAssets = harness.RELEASE_ASSETS.map((asset) => (
      asset.endsWith('.ext4') ? `${asset}.gz` : asset
    ));
    expect(() => harness.assertReleaseAssets(harness.RELEASE_ASSETS, compressedAssets))
      .not.toThrow();
    expect(() => harness.assertReleaseAssets(harness.RELEASE_ASSETS,
      compressedAssets.filter((asset) => asset !== 'enclave-rootfs.ext4.gz')))
      .toThrow(/enclave-rootfs\.ext4/);
    expect(() => harness.assertReleaseAssets(harness.RELEASE_ASSETS, []))
      .toThrow(/release-attested.*not accepted/);
    const source = implementationSource('artifacts', 'fixtures');
    expect(source).toContain('setup-enclave-artifacts.sh');
    expect(source).toContain("run('gh', [");
    expect(source).toContain(
      "apiTimeoutMs: require('../../../dist/types/runtime-options').CLOUD_HYPERVISOR_DEFAULT_API_TIMEOUT_MS",
    );
  });

  it('preserves global safety guards across the facade and all implementation modules', () => {
    const source = [
      fs.readFileSync(harnessPath, 'utf8'),
      implementationSource(
        ...fs.readdirSync(path.join(__dirname, '../enclave-smoke'))
          .filter(name => name.endsWith('.js'))
          .map(name => name.slice(0, -'.js'.length)),
      ),
    ].join('\n');
    expect(source).not.toMatch(/DEVELOPMENT_ALLOW_UNATTESTED|allow-unattested|fake.?vm|mock.?manager/i);
    expect(source).not.toContain('executor.sock');
    expect(source).not.toContain('host-executor-client');
    expect(source).not.toContain('capturePrimaryVmResidue');
  });

  it('accepts only canonical bounded public MCP results', () => {
    expect(harness.parsePublicToolResult({
      jsonrpc: '2.0',
      id: 3,
      result: {
        structuredContent: { status: 'ok', result: true },
        content: [{ type: 'text', text: '{"status":"ok","result":true}' }],
      },
    }, 3)).toEqual({ status: 'ok', result: true });
    expect(harness.parsePublicToolResult({
      jsonrpc: '2.0',
      id: 4,
      result: {
        structuredContent: { status: 'error' },
        content: [{ type: 'text', text: '{"status":"error"}' }],
      },
    }, 4)).toEqual({ status: 'error' });
    for (const invalid of [
      { jsonrpc: '2.0', id: 3, error: { message: 'failed' } },
      { jsonrpc: '2.0', id: 3, result: { structuredContent: { status: 'ok', debug: 'raw' }, content: [] } },
      { jsonrpc: '2.0', id: 3, result: { structuredContent: { status: 'ok', result: true }, content: [{ type: 'text', text: '{"status":"error"}' }] } },
    ]) {
      expect(() => harness.parsePublicToolResult(invalid, 3)).toThrow();
    }
  });

  it('requires live agent identity, capabilities, API proxy peer/port, and denial of unrelated routes', () => {
    const probe = harness.buildAgentGuestProbe();
    expect(probe.expected).toEqual({
      uid: 65534,
      gid: 65534,
      onlyExpectedInterfaces: true,
      emptyEffectiveCapabilities: true,
      noNewPrivileges: true,
      processLimit: 47,
      fileSizeLimit: 268435456,
      openFileLimit: 1024,
      apiProxyReachable: true,
      wrongPortBlocked: true,
      wrongPeerBlocked: true,
      githubPeerBlocked: true,
      publicEgressBlocked: true,
    });
    expect(probe.prompt).toContain('172.31.0.30", 10002');
    expect(probe.prompt).toContain('172.31.0.30", 10000');
    expect(probe.prompt).toContain('172.31.0.99", 10002');
    expect(probe.prompt).toContain('172.31.0.40", 8080');
    expect(probe.prompt).toContain('1.1.1.1", 443');
    const python = probe.prompt.split("python3 - <<'PY'\n")[1].split('\nPY')[0];
    expect(Buffer.byteLength(probe.prompt)).toBeLessThanOrEqual(4096);
    expect(() => execFileSync('python3', ['-c', 'import sys; compile(sys.stdin.read(), "<agent-probe>", "exec")'], {
      input: python,
    })).not.toThrow();
    expect(() => harness.assertExpectedToolResult({
      jsonrpc: '2.0',
      id: 5,
      result: {
        structuredContent: { status: 'ok', result: probe.expected },
        content: [{ type: 'text', text: JSON.stringify({ status: 'ok', result: probe.expected }) }],
      },
    }, 5, probe.expected, 'agent')).not.toThrow();
    expect(() => harness.assertExpectedToolResult({
      jsonrpc: '2.0',
      id: 5,
      result: {
        structuredContent: { status: 'ok', result: { ...probe.expected, wrongPortBlocked: false } },
        content: [{ type: 'text', text: JSON.stringify({
          status: 'ok', result: { ...probe.expected, wrongPortBlocked: false },
        }) }],
      },
    }, 5, probe.expected, 'agent')).toThrow(/guest assertion failed/);
  });

  it('exercises guest-visible aggregate ENOSPC and verifies the bounded probe cleans its data', () => {
    const script = harness.buildEnospcProbeScript();
    expect(script).toContain('errno.ENOSPC');
    expect(script).toContain('"/output"');
    expect(script).toContain('os.unlink(name)');
    expect(script).toContain('range(16)');
    expect(() => harness.buildEnospcProbeScript(768)).toThrow(/supported role ceiling/);
    expect(() => execFileSync('python3', ['-c', 'import sys; compile(sys.stdin.read(), "<enospc-probe>", "exec")'], {
      input: script,
    })).not.toThrow();
    const agentProbe = harness.buildAgentEnospcProbe();
    expect(agentProbe.expected).toEqual({ enospcObserved: true, probeFilesRemoved: true });
    expect(Buffer.byteLength(agentProbe.prompt)).toBeLessThanOrEqual(4096);
    const agentScript = agentProbe.prompt.split("python3 - <<'PY'\n")[1].split('\nPY')[0];
    expect(agentScript).toContain('range(8)');
    expect(() => execFileSync('python3', ['-c', 'import sys; compile(sys.stdin.read(), "<agent-enospc-probe>", "exec")'], {
      input: agentScript,
    })).not.toThrow();
    expect(agentProbe.prompt).toContain('print(encoded)');
    expect(() => harness.assertExpectedToolResult({
      jsonrpc: '2.0',
      id: 6,
      result: {
        structuredContent: {
          status: 'ok',
          result: { enospcObserved: true, probeFilesRemoved: true },
        },
        content: [{
          type: 'text',
          text: '{"status":"ok","result":{"enospcObserved":true,"probeFilesRemoved":true}}',
        }],
      },
    }, 6, { enospcObserved: true, probeFilesRemoved: true }, 'ENOSPC')).not.toThrow();
  });

  it('requires a guest OOM kill counter increase, not merely an error response', () => {
    const script = harness.buildOomProbeScript();
    expect(script).toContain('"/proc/vmstat"');
    expect(script).toContain('name == "oom_kill"');
    expect(script).toContain('signal == -9');
    expect(script).toContain('after > before');
    expect(() => execFileSync('python3', ['-c', 'import sys; compile(sys.stdin.read(), "<oom-probe>", "exec")'], {
      input: script,
    })).not.toThrow();
  });

  it.each(['success', 'output-failure', 'cleanup-failure', 'diagnostic-failure', 'both-fail',
    'wrong-link', 'regular-link', 'broken-link', 'direct-read-failure', 'alias-read-failure',
    'link-lstat-failure', 'link-readlink-failure', 'direct-stat-failure', 'alias-stat-failure',
    'direct-close-failure', 'alias-close-failure'])(
    'observes the real storage probe boundaries under %s without allocating disk', scenario => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-probe-milestones-'));
      try {
        const result = JSON.parse(execFileSync('python3', ['-c', String.raw`
import builtins, contextlib, errno, io, json, os, sys
root, scenario = sys.argv[1:]
source = sys.stdin.read()
real_open, real_write, real_close = os.open, os.write, os.close
real_file, real_exists = builtins.open, os.path.exists
real_lstat, real_stat, real_readlink = os.lstat, os.stat, os.readlink
marker = root + "/marker.jsonl"
output = root + "/out"
alias = root + "/alias"
source = source.replace('"/output/out"', json.dumps(output)).replace('"/awf/out"', json.dumps(alias))
if scenario == "regular-link":
    with real_file(alias, "wb") as handle: handle.write(b"false")
else:
    target = output
    if scenario in ("wrong-link", "broken-link"):
        target = root + "/other"
        if scenario == "wrong-link":
            with real_file(target, "wb") as handle: handle.write(b"false")
    os.symlink(target, alias)
probe_fd = 100000
def open_fd(name, flags, mode=0o777):
    if name == "/tmp/.awf-enclave-storage-probe.jsonl":
        if scenario in ("diagnostic-failure", "both-fail"):
            raise PermissionError(errno.EACCES, "PRIVATE_DIAGNOSTIC_ERROR")
        return real_open(marker, flags, mode)
    if name.startswith("/output/.awf-live-enospc-"):
        return probe_fd
    if name in (output, alias):
        return real_open(name, flags, mode)
    raise AssertionError("unexpected file")
def write_fd(fd, data):
    if fd == probe_fd:
        raise OSError(errno.EIO if scenario == "both-fail" else errno.ENOSPC, "PRIVATE_PROBE_ERROR")
    return real_write(fd, data)
def unlink(name):
    if scenario == "cleanup-failure":
        raise PermissionError(errno.EACCES, "PRIVATE_CLEANUP_ERROR")
def open_file(name, *args, **kwargs):
    if name not in (output, alias):
        raise AssertionError("unexpected output")
    if scenario == "output-failure":
        raise OSError(errno.EIO, "PRIVATE_OUTPUT_ERROR")
    handle = real_file(name, *args, **kwargs)
    if args and args[0] == "rb":
        label = "direct" if name == output else "alias"
        class Reader:
            def read(self, size):
                assert size == 1025
                if scenario == label + "-read-failure":
                    raise OSError(errno.EIO, "PRIVATE_READ_ERROR")
                return handle.read(size)
            def close(self):
                handle.close()
                if scenario == label + "-close-failure":
                    raise OSError(errno.EIO, "PRIVATE_CLOSE_ERROR")
        return Reader()
    return handle
def inspect(operation, action):
    if scenario == operation + "-failure":
        raise OSError(errno.EIO, "PRIVATE_INSPECT_ERROR")
    return action()
os.lstat = lambda name: inspect("link-lstat", lambda: real_lstat(name))
os.readlink = lambda name: inspect("link-readlink", lambda: real_readlink(name))
os.stat = lambda name: inspect("direct-stat" if name == output else "alias-stat", lambda: real_stat(name))
os.open, os.write = open_fd, write_fd
os.close = lambda fd: None if fd == probe_fd else real_close(fd)
os.unlink = unlink
os.path.exists = lambda name: False if name.startswith("/output/.awf-live-enospc-") else real_exists(name)
builtins.open = open_file
captured, errors, failure = io.StringIO(), io.StringIO(), None
with contextlib.redirect_stdout(captured), contextlib.redirect_stderr(errors):
    try:
        exec(compile(source, "<reviewed-storage-probe>", "exec"), {})
    except OSError as error:
        failure = error.errno
os.lstat, os.stat, os.readlink = real_lstat, real_stat, real_readlink
milestones = []
if real_exists(marker):
    with real_file(marker, encoding="ascii") as handle:
        milestones = [json.loads(line) for line in handle]
value = None
if real_exists(output):
    with real_file(output, encoding="utf8") as handle:
        value = json.load(handle)
print(json.dumps({"milestones": milestones, "output": value, "failure": failure, "errors": errors.getvalue()}))
`, directory, scenario], {
          input: harness.buildEnospcProbeScript(512), encoding: 'utf8',
        }));
        if (!['output-failure', 'cleanup-failure', 'both-fail'].includes(scenario)) {
          expect(result.failure).toBeNull();
          expect(result.output).toEqual({ enospcObserved: true, probeFilesRemoved: true });
        } else {
          expect(result.failure).toBe(scenario === 'cleanup-failure' ? 13 : 5);
          expect(result.output).toBeNull();
        }
        const stages = result.milestones.map((item: { stage: string }) => item.stage);
        if (scenario === 'success') {
          expect(stages).toEqual([
            'started', 'storage-complete', 'cleanup-started', 'cleanup-complete',
            'output-write-started', 'output-write-complete',
            'output-verified',
          ]);
          expect(result.milestones[1].enospcObserved).toBe(true);
          expect(result.milestones[3].probeFilesRemoved).toBe(true);
          expect(result.milestones[result.milestones.length - 1]).toEqual({
            stage: 'output-verified', symlink: true, targetMatches: true, sameFile: true,
            directReadable: true, aliasReadable: true, directMatchesExpected: true, aliasMatchesExpected: true,
          });
        } else if (scenario === 'output-failure') {
          expect(stages[stages.length - 1]).toBe('output-write-started');
        } else if (scenario === 'cleanup-failure') {
          expect(stages[stages.length - 1]).toBe('cleanup-started');
        } else if (scenario === 'diagnostic-failure' || scenario === 'both-fail') {
          expect(stages).toEqual([]);
          expect(result.errors).toContain('AWF_ENCLAVE_PROBE_DIAGNOSTIC write-failed');
        } else {
          const verification = result.milestones[result.milestones.length - 1];
          expect(verification.stage).toBe('output-verified');
          expect(verification.directMatchesExpected).toBe(scenario !== 'direct-read-failure');
          expect(verification.aliasMatchesExpected).toBe(
            !['wrong-link', 'regular-link', 'broken-link', 'alias-read-failure'].includes(scenario),
          );
          expect(verification.targetMatches).toBe(
            !['wrong-link', 'regular-link', 'broken-link', 'link-lstat-failure', 'link-readlink-failure'].includes(scenario),
          );
          if (scenario.endsWith('-failure')) {
            expect(result.milestones).toContainEqual({
              stage: 'output-check-failed', operation: scenario.slice(0, -'-failure'.length), errno: 5,
            });
          }
          if (scenario === 'wrong-link' || scenario === 'regular-link' || scenario === 'broken-link') {
            expect(verification.sameFile).toBe(false);
          }
        }
        expect(JSON.stringify(result.milestones)).not.toContain(directory);
        expect(result.errors).not.toContain('PRIVATE_');
      } finally {
        fs.rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it('uses the production finite-schema grammar for every live response contract', () => {
    const scriptProbe = harness.buildScriptGuestProbe();
    const agentProbe = harness.buildAgentGuestProbe();
    const agentEnospc = harness.buildAgentEnospcProbe();
    const scriptEnospcExpected = { enospcObserved: true, probeFilesRemoved: true };
    const oomExpected = { childKilledByOom: true, oomKillCounterIncreased: true };
    const schemasAndValues = [
      [scriptProbe.schema, scriptProbe.expected],
      [agentProbe.schema, agentProbe.expected],
      [agentEnospc.schema, agentEnospc.expected],
      [harness.buildConstantObjectSchema(scriptEnospcExpected), scriptEnospcExpected],
      [harness.buildConstantObjectSchema(oomExpected), oomExpected],
      [{ type: 'enum', values: ['AWF_ENCLAVE_LIVE_AGENT_RESULT'] }, 'AWF_ENCLAVE_LIVE_AGENT_RESULT'],
      [{ type: 'const', value: true }, true],
    ] as const;
    for (const [rawSchema, value] of schemasAndValues) {
      const parsed = validateSchema(rawSchema);
      expect(parsed.valid).toBe(true);
      if (parsed.valid) expect(validateValueAgainstSchema(parsed.schema, value)).toBe(true);
    }
  });

  it('requires identity-checked crash recovery without accepting replayed success', () => {
    const before = {
      runId: 'a'.repeat(32),
      invocationId: 'b'.repeat(32),
      state: 'pending',
      directory: '/host/invocation',
      directoryIdentity: { device: 1, inode: 2 },
      ancestors: [{ path: '/host', identity: { device: 1, inode: 3 } }],
      mount: { mountId: 1, device: 2 },
      snapshot: { path: '/storage/artifacts/run-1', identity: { device: 3, inode: 4 } },
      storage: {
        directory: '/storage',
        parentIdentity: { device: 1, inode: 5 },
        ancestors: [{ path: '/', identity: { device: 1, inode: 1 } }],
        directoryIdentity: { device: 4, inode: 5 },
        mountedIdentity: { device: 4, inode: 6 },
        mounts: [{ mountId: 7, device: 8 }],
      },
    };
    const cleaned = { ...before, state: 'cleaned' };
    expect(() => harness.assertRecoveredInvocation(before, cleaned, [{ record: cleaned }]))
      .not.toThrow();
    expect(() => harness.assertRecoveredInvocation(before, before, [{ record: before }]))
      .toThrow(/exact interrupted invocation/);
    expect(() => harness.assertRecoveredInvocation(before, cleaned, [
      { record: cleaned }, { record: cleaned },
    ])).toThrow(/exact interrupted invocation/);
    expect(() => harness.assertRecoveredInvocation(before, {
      ...cleaned,
      storage: { ...before.storage, directoryIdentity: { device: 99, inode: 99 } },
    }, [{ record: cleaned }])).toThrow(/exact interrupted invocation/);
    expect(() => harness.assertNoSuccessfulResult({
      result: { structuredContent: { status: 'ok' } },
    })).toThrow(/successful result/);
    expect(() => harness.assertNoSuccessfulResult({
      error: { code: -32603, message: 'interrupted' },
    })).not.toThrow();
    const source = implementationSource('scenarios');
    expect(source).toContain("process.kill(vmmPid, 'SIGKILL')");
    expect(source).toContain('killAwfForRecovery(context.awf)');
    expect(source).toContain("context.awf = context.launchAwf('recovery', 'combined')");
    expect(source).toContain("recoveryTools = await requestMcp");
    expect(source).toContain("open(\"/output/cancel-probe-started\"");
    expect(source).toContain("cancellationController.abort()");
    expect(source).toContain('open("/output/timeout-probe-started"');
    expect(source).toContain("waitForInvocationOutcome(context.journalRoot, timeoutActive.record, 'timeout')");
    expect(source).toContain("waitForInvocationOutcome(context.journalRoot, cancellationActive.record, 'cancelled')");
  });

  it('preserves first-run diagnostics and isolates recovery state', () => {
    const source = implementationSource('runner', 'scenarios', 'commands');
    expect(source).toContain('...artifacts.enclaveArtifactEnvironment');
    expect(source).toContain("path.join(context.root, 'awf-work-recovery')");
    expect(source).toContain("path.join(context.root, 'awf-config-recovery.json')");
    expect(source).toContain('captureStderr: true');
    expect(source).toContain('...context.preRestartLogContents');
    expect(source).toContain('process.exitCode = 1');
    expect(source).toContain('fs.chmodSync(workspace, 0o755)');
    expect(source).toContain("mode: 0o644");
  });

  it('propagates public-client cancellation by closing its in-flight MCP request', async () => {
    let bodyReceived!: () => void;
    let clientDisconnected!: () => void;
    const received = new Promise<void>((resolve) => { bodyReceived = resolve; });
    const disconnected = new Promise<void>((resolve) => { clientDisconnected = resolve; });
    const server = http.createServer((request, response) => {
      request.on('end', bodyReceived);
      request.resume();
      response.on('close', clientDisconnected);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test MCP server did not bind');
    try {
      const controller = new AbortController();
      const pending = harness.requestMcp(
        `http://127.0.0.1:${address.port}/mcp`,
        'test-gateway-key',
        1,
        'tools/call',
        {},
        controller.signal,
      );
      await received;
      controller.abort();
      await expect(pending).resolves.toBeUndefined();
      await disconnected;
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('destroys stalled public MCP requests when their bounded timeout expires', async () => {
    let requestClosed!: () => void;
    const closed = new Promise<void>((resolve) => { requestClosed = resolve; });
    const server = http.createServer((request, response) => {
      request.on('close', requestClosed);
      response.on('close', requestClosed);
      request.resume();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Test MCP server did not bind');
    try {
      await expect(harness.requestMcp(
        `http://127.0.0.1:${address.port}/mcp`,
        'test-gateway-key',
        2,
        'tools/call',
        {},
        undefined,
        25,
      )).rejects.toThrow(/request failed/);
      await closed;
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('detects synthetic raw-output leaks without echoing the sentinel', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-enclave-redaction-'));
    const sentinel = 'AWF_ENCLAVE_LIVE_OUTPUT_SENTINEL_synthetic';
    try {
      const diagnostic = path.join(directory, 'audit.jsonl');
      fs.writeFileSync(diagnostic, '{"category":"success"}\n');
      expect(() => harness.assertNoSentinelLeak([directory], ['safe'], sentinel)).not.toThrow();
      fs.writeFileSync(diagnostic, `{"message":"${sentinel}"}\n`);
      try {
        harness.assertNoSentinelLeak([directory], [], sentinel);
        throw new Error('expected sentinel leak rejection');
      } catch (error) {
        expect((error as Error).message).not.toContain(sentinel);
        expect((error as Error).message).toMatch(/sentinel escaped/);
      }
      expect(() => harness.assertNoSentinelLeak([], [sentinel], sentinel)).toThrow(/captured log/);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('scans the opened diagnostic even if its pathname is replaced during inspection', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-enclave-scan-race-'));
    const diagnostic = path.join(directory, 'audit.jsonl');
    const displaced = path.join(directory, 'audit.original');
    const sentinel = 'AWF_ENCLAVE_LIVE_OUTPUT_SENTINEL_race';
    const nodeFs = require('fs') as typeof fs;
    fs.writeFileSync(diagnostic, sentinel);
    const originalStat = fs.statSync;
    const originalFstat = fs.fstatSync;
    const replace = () => {
      fs.renameSync(diagnostic, displaced);
      fs.writeFileSync(diagnostic, 'safe replacement');
    };
    const stat = jest.spyOn(nodeFs, 'statSync').mockImplementation((...args) => {
      const result = originalStat(...args);
      if (args[0] === diagnostic) replace();
      return result;
    });
    const fstat = jest.spyOn(nodeFs, 'fstatSync').mockImplementation((...args) => {
      const result = originalFstat(...args);
      replace();
      return result;
    });
    try {
      expect(() => harness.assertNoSentinelLeak([directory], [], sentinel))
        .toThrow(/sentinel escaped/);
    } finally {
      stat.mockRestore();
      fstat.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rejects a diagnostic replaced by a symlink before opening without exposing paths', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-enclave-scan-link-'));
    const diagnostic = path.join(directory, 'audit.jsonl');
    const target = path.join(directory, 'private.original');
    const nodeFs = require('fs') as typeof fs;
    const originalOpen = fs.openSync;
    fs.writeFileSync(diagnostic, 'safe');
    fs.writeFileSync(target, 'private data');
    const open = jest.spyOn(nodeFs, 'openSync').mockImplementation((...args) => {
      if (args[0] === diagnostic) {
        fs.unlinkSync(diagnostic);
        fs.symlinkSync(target, diagnostic);
      }
      return originalOpen(...args);
    });
    try {
      expect(() => harness.assertNoSentinelLeak([directory], [], 'sentinel'))
        .toThrow('Could not inspect live enclave diagnostic file');
    } finally {
      open.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('bounds reads of a growing diagnostic and closes the descriptor on rejection', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-enclave-scan-growth-'));
    const diagnostic = path.join(directory, 'audit.jsonl');
    const nodeFs = require('fs') as typeof fs;
    const originalFstat = fs.fstatSync;
    fs.writeFileSync(diagnostic, 'safe');
    const fstat = jest.spyOn(nodeFs, 'fstatSync').mockImplementation((...args) => {
      const result = originalFstat(...args);
      fs.truncateSync(diagnostic, 16 * 1024 * 1024 + 1);
      return result;
    });
    const read = jest.spyOn(nodeFs, 'readSync');
    const close = jest.spyOn(nodeFs, 'closeSync');
    try {
      expect(() => harness.assertNoSentinelLeak([directory], [], 'sentinel'))
        .toThrow(/exceeded the scan bound/);
      expect(read).toHaveBeenCalledTimes(1);
      expect(close).toHaveBeenCalledWith(fstat.mock.calls[0][0]);
    } finally {
      fstat.mockRestore();
      read.mockRestore();
      close.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('gates KVM acceptance separately and fails closed after explicit opt-in', () => {
    const workflow = fs.readFileSync(workflowPath, 'utf8');
    expect(workflow).toContain('run_live_kvm:');
    expect(workflow).toContain('default: false');
    expect(workflow).toContain('assertGithubHostedRunnerEligibility()');
    expect(workflow).toContain('cloud-hypervisor-enclave-live-smoke.js');
    expect(workflow).toContain("always() && !cancelled() && github.event_name == 'workflow_dispatch'");
    expect(workflow).toContain("inputs.run_live_kvm && needs.deterministic.result == 'success'");
    expect(workflow).not.toMatch(/continue-on-error|\|\| true|exit 0/);
  });

  it('invokes both executor tools over the public MCP HTTP route', () => {
    const source = implementationSource('fixtures', 'scenarios');
    expect(source).toContain('/mcp/awf-enclave');
    expect(source).toContain("name: 'enclave_run_script'");
    expect(source).toContain("name: 'enclave_run_agent'");
    expect(source).toContain("'tools/call'");
    expect(source).not.toContain('executor.sock');
    expect(source).not.toContain('host-executor-client');
  });
});
