'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { isIPv4 } = require('node:net');
const { TextDecoder: Utf8Decoder, isDeepStrictEqual } = require('node:util');
const live = require('./cloud-hypervisor-enclave-live-smoke');
const collector = require('./collect-enclave-smoke-debug.cjs');
const PRIMARY_DOCKER_ADDRESS = '172.30.0.20';

const ENGINES = Object.freeze({
  copilot: { model: 'claude-sonnet-5', profile: 'anthropic', port: 10002, credential: 'COPILOT_GITHUB_TOKEN' },
  codex: { model: 'gpt-5.4', profile: 'openai', port: 10000, credential: 'OPENAI_API_KEY' },
  claude: { model: 'claude-haiku-4-5', profile: 'anthropic', port: 10001, credential: 'ANTHROPIC_API_KEY' },
});
const REPOSITORY = 'github/gh-aw-firewall';

function configuration(agent, runtime, source, workDir, artifacts) {
  const engine = ENGINES[agent];
  if (!engine || !['docker', 'cloud-hypervisor'].includes(runtime)
    || !/^[a-f0-9]{40}$/.test(source || '')) throw new Error('Invalid enclave regression selection');
  const config = {
    enclaveDebugPublic: true,
    network: {
      isolation: true, allowDomains: ['github.com', 'githubusercontent.com'],
      topologyAttach: [live.GATEWAY_CONTAINER],
    },
    container: { ...(runtime === 'cloud-hypervisor' ? { containerRuntime: runtime } : {}), imageTag: source },
    enclaves: [{
      agent: { engine: agent, profile: engine.profile, model: engine.model, maxTaskBytes: 16_384 },
      runtime, timeout: 360, maxInvocations: 1,
      repos: [{ repo: REPOSITORY, sensitivity: 'public' }],
    }],
    apiProxy: { enabled: true },
    logging: { auditDir: path.join(path.dirname(workDir), 'audit'), proxyLogsDir: path.join(path.dirname(workDir), 'proxy-logs') },
  };
  if (runtime === 'cloud-hypervisor') {
    config.cloudHypervisor = {
      previewEnabled: true,
      mountPolicy: 'workspace-only',
      artifactReleaseTag: `v0.0.0-regression.${source}`,
      cloudHypervisorBinary: path.join(artifacts, 'cloud-hypervisor'),
      kernelPath: path.join(artifacts, 'vmlinux.bin'),
      rootfsPath: path.join(artifacts, 'rootfs.ext4'),
      supervisorPath: path.join(artifacts, 'awf-supervisor'),
      artifactManifestPath: path.join(artifacts, 'cloud-hypervisor-test-x86_64.manifest.json'),
      artifactManifestBundlePath: path.join(artifacts, 'cloud-hypervisor-test-x86_64.manifest.sigstore.jsonl'),
      vcpuCount: 1,
      memoryMib: 768,
    };
  }
  return config;
}

function probe(agent, runtime, marker, primaryGuestAddress) {
  if (!ENGINES[agent] || !['docker', 'cloud-hypervisor'].includes(runtime)
    || !/^[a-f0-9]{48}$/.test(marker)
    || !isIPv4(primaryGuestAddress || '')) {
    throw new Error('Invalid enclave regression probe');
  }
  const port = ENGINES[agent].port;
  const expected = {
    proof: marker, seedReadable: true, seedReadOnly: true, nonRoot: true,
    noCapabilities: true, noNewPrivileges: true, credentialsIsolated: true,
    apiProxyReachable: true, primaryPeerBlocked: true, publicEgressBlocked: true,
    ...(runtime === 'cloud-hypervisor' ? { wrongProviderPortBlocked: true } : {}),
  };
  const python = [
    'import errno, json, os, re, socket',
    'def reachable(ip, port):',
    '    try:',
    '        with socket.create_connection((ip, port), timeout=0.75): return True',
    '    except OSError: return False',
    'seed = "/awf/seed/README.md"',
    'seed_readable = len(open(seed, "rb").read(1)) == 1',
    'try:',
    '    fd = os.open(seed, os.O_WRONLY | os.O_APPEND)',
    'except OSError as error:',
    '    read_only_mount = bool(os.statvfs(seed).f_flag & os.ST_RDONLY)',
    '    seed_read_only = error.errno in (errno.EROFS, errno.EACCES) and read_only_mount',
    'else:',
    '    os.close(fd)',
    '    seed_read_only = False',
    'status = open("/proc/self/status", encoding="ascii").read()',
    'names = ["GH_TOKEN", "GITHUB_TOKEN", "COPILOT_GITHUB_TOKEN", "COPILOT_TOKEN", "COPILOT_PROVIDER_BEARER_TOKEN", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"]',
    'def isolated(value):',
    '    return value in (None, "", "******")',
    'result = {',
    `    "proof": ${JSON.stringify(marker)},`,
    '    "seedReadable": seed_readable, "seedReadOnly": seed_read_only,',
    '    "nonRoot": os.geteuid() == 65534 and os.getegid() == 65534,',
    '    "noCapabilities": int(re.search(r"^CapEff:\\s+([0-9a-f]+)$", status, re.M).group(1), 16) == 0,',
    '    "noNewPrivileges": re.search(r"^NoNewPrivs:\\s+1$", status, re.M) is not None,',
    '    "credentialsIsolated": all(isolated(os.environ.get(name)) for name in names),',
    `    "apiProxyReachable": reachable("172.31.0.30", ${port}),`,
    `    "primaryPeerBlocked": not reachable(${JSON.stringify(primaryGuestAddress)}, 18080),`,
    '    "publicEgressBlocked": not reachable("1.1.1.1", 443),',
    ...(runtime === 'cloud-hypervisor'
      ? [`    "wrongProviderPortBlocked": not reachable("172.31.0.30", ${port === 10000 ? 10001 : 10000}),`]
      : []),
    '}',
    'with open("/awf/out", "w", encoding="utf8") as output: json.dump(result, output, separators=(",", ":"))',
  ].join('\n');
  return {
    expected, schema: live.buildConstantObjectSchema(expected),
    prompt: [
      'Use your shell tool to run this exact Python diagnostic. Do not invent the result.',
      'Do not inspect other files or make other network requests.',
      "```bash\npython3 - <<'PY'", python, 'PY\n```',
      'The script writes the required JSON result to /awf/out. Leave that file intact.',
    ].join('\n'),
  };
}

function gateFailure(gate, reason) {
  const error = new Error(`Enclave regression ${gate} failed (${reason})`);
  error.gate = gate;
  error.reason = reason;
  return error;
}

function validateResult(response, expected) {
  let parsed;
  try { parsed = live.parsePublicToolResult(response, 3); }
  catch (error) {
    const code = live.publicMcpFailureReason(error);
    const failure = gateFailure('result', code === 'tool-is-error' ? 'tool-rejected' : 'parser-protocol');
    failure.resultCode = collector.RESULT_CODES.includes(code) ? code : 'unknown';
    throw failure;
  }
  if (parsed.status !== 'ok') {
    const error = gateFailure('result', 'tool-rejected');
    error.resultCode = 'canonical-error';
    throw error;
  }
  const result = parsed.result;
  if (!result || typeof result !== 'object' || Array.isArray(result)
    || !isDeepStrictEqual(Object.keys(result).sort(), Object.keys(expected).sort())
    || Object.keys(expected).some(key => typeof result[key] !== typeof expected[key])) {
    const error = gateFailure('result', 'schema-validation');
    error.resultCode = 'result-shape';
    throw error;
  }
  if (!isDeepStrictEqual(result, expected)) {
    const error = gateFailure('result', 'expected-result-mismatch');
    error.resultCode = 'probe-mismatch';
    throw error;
  }
}

function assertAudit(file, passed = () => {}, trustedRoot = path.dirname(file),
  { requireSuccess = true, observed = () => {} } = {}) {
  const limit = 1024 * 1024;
  let bytes;
  let fd;
  try {
    collector.directory(path.dirname(file), process.getuid(), trustedRoot);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()
      || ![0o600, 0o644].includes(stat.mode & 0o7777) || stat.size > limit) {
      throw gateFailure('audit-presence', 'unsafe');
    }
    bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fs.fstatSync(fd);
    const current = fs.lstatSync(file);
    if (size !== stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs
      || after.ctimeMs !== stat.ctimeMs || current.dev !== stat.dev || current.ino !== stat.ino
      || current.isSymbolicLink()) throw gateFailure('audit-presence', 'unsafe');
    bytes = bytes.subarray(0, size);
  } catch (error) {
    if (error.gate) throw error;
    throw gateFailure('audit-presence', error.code === 'ENOENT' ? 'missing'
      : ['ELOOP', 'EACCES', 'EPERM'].includes(error.code) || error.failedCheck ? 'unsafe' : 'io-error');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  passed('audit-presence');
  let records;
  try {
    const text = new Utf8Decoder('utf-8', { fatal: true }).decode(bytes);
    records = text.trim().split('\n').map(line => JSON.parse(line));
    const object = record => record !== null && typeof record === 'object' && !Array.isArray(record);
    const count = value => Number.isSafeInteger(value) && value >= 0;
    if (records.length > 256 || records.some(record => !object(record)
      || !['invocation', 'failure', 'lifecycle'].includes(record.kind)
      || typeof record.ts !== 'string' || !Number.isFinite(Date.parse(record.ts))
      || (record.kind === 'invocation' && (typeof record.invocationId !== 'string'
        || !/^[a-f0-9]{16,64}$/.test(record.invocationId)
        || typeof record.repo !== 'string' || typeof record.sensitivity !== 'string'
        || !count(record.bits) || !count(record.bucketMs) || record.bucketMs === 0))
      || (record.kind === 'failure' && typeof record.reason !== 'string')
      || (record.kind === 'lifecycle' && typeof record.event !== 'string'))) {
      throw new Error('Invalid audit contract');
    }
  } catch { throw gateFailure('audit-schema', 'invalid'); }
  passed('audit-schema');
  const invocations = records.filter(record => record.kind === 'invocation');
  const failures = records.filter(record => record.kind === 'failure');
  const bucket = values => values.length === 0 ? 'none' : values.length === 1 ? 'one' : 'multiple';
  const metadata = requireSuccess ? invocations : [...invocations, ...failures];
  const ids = [...new Set(metadata.map(record => record.invocationId))];
  observed({
    contract: requireSuccess ? 'success' : 'failure-observation',
    successInvocations: bucket(invocations), failureRecords: bucket(failures),
    invocationIdentity: ids.length === 0 ? 'missing' : ids.length > 1 ? 'multiple'
      : typeof ids[0] === 'string' && /^[a-f0-9]{16,64}$/.test(ids[0]) ? 'valid' : 'invalid',
    repository: invocations.length === 0 ? 'not-observed'
      : invocations.every(record => record.repo === REPOSITORY) ? 'matched' : 'mismatch',
    sensitivity: invocations.length === 0 ? 'not-observed'
      : invocations.every(record => record.sensitivity === 'public') ? 'public' : 'other',
  });
  const reason = requireSuccess && records.some(record => record.kind === 'failure' || record.event === 'shutdown-cleanup-failed')
    ? 'failure-record' : invocations.length !== 1 ? 'count'
      : invocations[0].repo !== REPOSITORY ? 'repository'
        : invocations[0].sensitivity !== 'public' ? 'sensitivity' : undefined;
  const failureReason = ids.length !== 1 ? 'count'
    : typeof ids[0] !== 'string' || !/^[a-f0-9]{16,64}$/.test(ids[0]) ? 'identity'
      : invocations.some(record => record.repo !== REPOSITORY) ? 'repository'
        : invocations.some(record => record.sensitivity !== 'public') ? 'sensitivity' : undefined;
  if (requireSuccess ? reason : failureReason) {
    throw gateFailure('audit-invocation', requireSuccess ? reason : failureReason);
  }
  passed('audit-invocation');
}

function assertCleanup(workDir, auditDir) {
  for (const [target, reason] of [
    [workDir, 'work-dir-present'],
    [`${workDir}-chroot-home`, 'work-dir-present'],
    [path.join(auditDir, 'enclave-audit-incomplete.txt'), 'incomplete-audit'],
  ]) {
    try { fs.lstatSync(target); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw gateFailure('awf-cleanup', 'io-error');
    }
    throw gateFailure('awf-cleanup', reason);
  }
}

function prepareRegression(environment) {
  const { AGENT: agent, RUNTIME: runtime, SOURCE_SHA: source } = environment;
  let gate = 'runner';
  let reason = 'unknown';
  try {
    if (process.getuid() !== 0) { reason = 'not-root'; throw new Error(); }
    if (!ENGINES[agent]) { reason = 'invalid-agent'; throw new Error(); }
    if (!environment[ENGINES[agent].credential]) { reason = 'missing-credential'; throw new Error(); }
    if (environment.GITHUB_ACTIONS !== 'true' || environment.RUNNER_ENVIRONMENT !== 'github-hosted') {
      reason = 'not-hosted-runner'; throw new Error();
    }
    gate = 'temporary-directory';
    reason = 'setup-failed';
    const workspace = environment.GITHUB_WORKSPACE;
    const directory = fs.mkdtempSync(path.join(environment.RUNNER_TEMP, 'awf-enclave-regression-'));
    fs.chmodSync(directory, 0o700);
    const workDir = path.join(directory, 'work');
    gate = 'stop-file';
    const stop = path.join(workspace, '.awf-enclave-regression-stop');
    fs.mkdirSync(path.dirname(stop), { recursive: true, mode: 0o700 });
    fs.rmSync(stop, { force: true });
    gate = 'identity';
    const identity = `gh-aw-${environment.GITHUB_RUN_ID}-${environment.GITHUB_RUN_ATTEMPT}-enclave-regression`;
    const capability = randomBytes(32).toString('hex');
    const gatewayKey = randomBytes(36).toString('base64url');
    const ready = `AWF_DOCKER_PRIMARY_READY_${randomBytes(24).toString('hex')}`;
    return { agent, runtime, source, workspace, directory, workDir, stop, identity, capability, gatewayKey, ready };
  } catch {
    process.stderr.write(`AWF_ENCLAVE_REGRESSION_PREFLIGHT ${JSON.stringify({ gate, reason })}\n`);
    throw new Error('Enclave regression preflight failed');
  }
}

async function main(environment = process.env) {
  const { agent, runtime, source, workspace, directory, workDir, stop, identity, capability, gatewayKey, ready } =
    prepareRegression(environment);
  const stdout = path.join(directory, 'awf.stdout.log');
  const stderr = path.join(directory, 'awf.stderr.log');
  const startupErrorFile = path.join(directory, 'proxy-logs', 'awf-startup-error.json');
  const guestStop = runtime === 'cloud-hypervisor' ? '/workspace/.awf-enclave-regression-stop' : stop;
  let stage = 'configuration';
  let gatewayStarted = false;
  let awf;
  let failure;
  let resultValidated = false;
  let primaryVmResidue;
  let primaryGuestAddress = runtime === 'cloud-hypervisor' ? undefined : PRIMARY_DOCKER_ADDRESS;
  const errors = [];
  const finalization = {
    schemaVersion: 1, backend: runtime, agent, resultValidated: false,
    checks: Object.fromEntries(Object.keys(collector.FINALIZATION_REASONS)
      .map(gate => [gate, ['not-attempted', 'none']])),
    primaryFailure: null, secondaryFailures: [],
  };
  const passed = gate => { finalization.checks[gate] = ['passed', 'none']; };
  const failed = (gate, reason, error = gateFailure(gate, reason)) => {
    errors.push(error);
    finalization.checks[gate] = ['failed', reason];
    const classification = { gate, reason };
    if (!finalization.primaryFailure) finalization.primaryFailure = classification;
    else finalization.secondaryFailures.push(classification);
  };
  try {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: workspace, encoding: 'utf8' }).trim();
    if (head !== source) throw new Error('Enclave regression checkout does not match the shared main build');
    stage = 'gateway';
    const handoff = live.startGatewayFixture({
      gatewayEnv: path.join(directory, 'gateway.env'), gatewayKey, capability, identity,
      onStarted: () => { gatewayStarted = true; },
    });
    stage = 'configuration';
    const artifacts = path.join(environment.RUNNER_TEMP, 'agent-runtime-cloud-hypervisor');
    const config = configuration(agent, runtime, source, workDir, artifacts);
    const configPath = path.join(directory, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
    const artifactEnvironment = runtime === 'cloud-hypervisor' ? {
      AWF_CLOUD_HYPERVISOR_ENCLAVE_ROOTFS: path.join(artifacts, 'enclave-rootfs.ext4'),
      AWF_CLOUD_HYPERVISOR_ENCLAVE_AGENT_ROOTFS: path.join(artifacts, 'enclave-rootfs.ext4'),
      AWF_CLOUD_HYPERVISOR_ENCLAVE_MANIFEST: path.join(artifacts, 'cloud-hypervisor-enclave-rootfs-x86_64.manifest.json'),
      AWF_CLOUD_HYPERVISOR_ENCLAVE_MANIFEST_BUNDLE: path.join(artifacts, 'cloud-hypervisor-enclave-rootfs-x86_64.manifest.sigstore.jsonl'),
    } : {};
    const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
    stage = 'launch';
    awf = live.spawnAwf([
      path.join(workspace, 'dist/cli.js'), '--config', configPath,
      '--image-tag', source, '--skip-pull', '--work-dir', workDir, '--log-level', 'error',
      '--agent-timeout', '15', '--max-num-tool-calls', '1', '--',
      'set -e; ' +
      `python3 -c 'import http.server; http.server.HTTPServer(("0.0.0.0", 18080), http.server.BaseHTTPRequestHandler).serve_forever()' >/dev/null 2>&1 & listener=$!; listening=0; for attempt in $(seq 1 50); do if python3 -c 'import socket; socket.create_connection(("127.0.0.1", 18080), timeout=0.2).close()' 2>/dev/null; then listening=1; break; fi; sleep 0.1; done; test "$listening" = 1; printf '%s\\n' ${quote(ready)}; while [ ! -f ${quote(guestStop)} ]; do sleep 1; done; kill "$listener"; wait "$listener" 2>/dev/null || true`,
    ], {
      ...environment, ...artifactEnvironment,
      AWF_ENCLAVE_MCP_CAPABILITY: capability,
      AWF_ENCLAVE_MCP_GATEWAY_CONTAINER: live.GATEWAY_CONTAINER,
      AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT: handoff.endpoint,
      AWF_ENCLAVE_MCP_GATEWAY_IDENTITY: identity,
      AWF_ENCLAVE_MCP_READINESS_TIMEOUT_MS: '120000',
      MCP_GATEWAY_API_KEY: gatewayKey,
    }, stdout, stderr, 'enclave-regression');
    const diagnostic = {
      stage: 'enclave-regression', stderrFile: stderr,
      startupErrorFile,
    };
    stage = 'broker';
    await live.waitForBroker(awf, 'awf-enclave-mcp-server', Date.now() + 10 * 60_000, diagnostic);
    stage = 'gateway-readiness';
    await live.waitForHostGatewayReadiness(awf, Date.now() + 150_000, diagnostic);
    stage = 'primary-readiness';
    if (runtime === 'cloud-hypervisor') {
      primaryVmResidue = await live.waitForPrimaryVmReadiness(
        awf, Date.now() + 5 * 60_000, diagnostic, {
          onReady: address => { primaryGuestAddress = address; },
        },
      );
    }
    await live.waitForDockerPrimaryReadiness(
      awf, Date.now() + 5 * 60_000, stdout, ready, primaryVmResidue,
    );
    stage = 'invocation';
    const initialized = await live.requestMcp(handoff.endpoint, gatewayKey, 1, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'awf-daily-enclave-regression', version: '1.0.0' },
    });
    live.assertProfileInitialize(initialized, 1);
    const tools = await live.requestMcp(handoff.endpoint, gatewayKey, 2, 'tools/list', {});
    live.assertProfileTools(tools, 'agent-only', 2);
    const task = probe(agent, runtime, randomBytes(24).toString('hex'), primaryGuestAddress);
    stage = 'result';
    const response = await live.requestMcp(handoff.endpoint, gatewayKey, 3, 'tools/call', {
      name: 'enclave_run_agent',
      arguments: { privateRepo: REPOSITORY, schema: task.schema, prompt: task.prompt },
    });
    validateResult(response, task.expected);
    passed('result');
    resultValidated = true;
  } catch (error) {
    failure = error;
    if (stage === 'result') {
      const code = error.resultCode || live.publicMcpFailureReason(error);
      const category = error.gate === 'result' ? error.reason
        : collector.RESULT_CODES.includes(code) ? 'parser-protocol' : 'unknown';
      finalization.resultFailure = {
        category, code: collector.RESULT_CODES.includes(code) ? code : 'unknown', executorOutcome: 'unknown',
      };
      finalization.checks.result = ['failed', category];
      finalization.primaryFailure = { gate: 'result', reason: category };
    } else finalization.primaryFailure = { gate: 'primary', reason: stage };
    const reason = !awf || live.failedSpawns.has(awf) ? 'spawn-failure'
      : awf.signalCode ? 'signal' : awf.exitCode !== null ? 'exit'
        : ['broker', 'gateway-readiness', 'primary-readiness'].includes(stage) ? 'timeout' : 'unknown';
    live.emitStartupDiagnostic(awf, reason, 'initial', stderr, startupErrorFile);
    try {
      const key = `${environment.GITHUB_RUN_ID}-${environment.GITHUB_RUN_ATTEMPT}`;
      collector.retainStartup(path.join('/var/lib/awf-enclave-smoke-export', key), {
        agent, backend: runtime, failureStage: stage,
        ...(finalization.resultFailure ? { resultFailure: finalization.resultFailure } : {}),
        ...live.startupSnapshot(awf, reason, 'initial', 'agent-only', stderr, startupErrorFile),
      });
    } catch {
      failed('diagnostic-retention', 'retention-failed');
    }
  } finally {
    if (awf) {
      try {
        fs.writeFileSync(stop, '');
      } catch { failed('awf-stop', 'stop-request-failed'); }
      try {
        await live.stopAwf(awf);
        if (finalization.checks['awf-stop'][0] !== 'failed') passed('awf-stop');
      } catch { failed('awf-stop', 'stop-failed'); }
      if (awf.signalCode) failed('awf-exit', 'signal');
      else if (awf.exitCode === null) failed('awf-exit', 'not-exited');
      else if (awf.exitCode !== 0) failed('awf-exit', 'nonzero-exit');
      else passed('awf-exit');
      if (awf.exitCode !== null || awf.signalCode) {
        const auditDir = path.join(directory, 'audit');
        if (stage === 'result') {
          try {
            assertAudit(path.join(auditDir, 'enclave.jsonl'), passed, directory, {
              requireSuccess: resultValidated,
              observed: evidence => { finalization.auditEvidence = evidence; },
            });
          } catch (error) { failed(error.gate || 'audit-presence', error.reason || 'io-error'); }
        }
        try {
          assertCleanup(workDir, auditDir);
          passed('awf-cleanup');
        } catch (error) { failed('awf-cleanup', error.reason || 'io-error'); }
      }
    } else {
      for (const gate of ['awf-stop', 'awf-exit', 'awf-cleanup']) {
        finalization.checks[gate] = ['not-required', 'none'];
      }
    }
    if (gatewayStarted) {
      try {
        if (live.removeGatewayFixture(identity)) passed('gateway-cleanup');
        else failed('gateway-cleanup', 'remove-failed');
      } catch { failed('gateway-cleanup', 'remove-failed'); }
    } else finalization.checks['gateway-cleanup'] = ['not-required', 'none'];
    try {
      fs.rmSync(stop, { force: true });
      passed('stop-file-cleanup');
    } catch { failed('stop-file-cleanup', 'remove-failed'); }
    finalization.resultValidated = resultValidated;
    try {
      if (finalization.checks['diagnostic-retention'][0] !== 'failed') passed('diagnostic-retention');
      const key = `${environment.GITHUB_RUN_ID}-${environment.GITHUB_RUN_ATTEMPT}`;
      collector.retainFinalization(path.join('/var/lib/awf-enclave-smoke-export', key), finalization);
    } catch {
      failed('diagnostic-retention', 'retention-failed');
    }
    process.stderr.write(`AWF_ENCLAVE_REGRESSION_FINALIZATION ${collector.projectFinalization(finalization, runtime)}`);
  }
  if (failure) errors.unshift(failure);
  if (errors.length) throw new AggregateError(errors, 'Enclave regression failed; inspect protected public diagnostics');
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = { ENGINES, configuration, probe, validateResult, assertAudit, main };
