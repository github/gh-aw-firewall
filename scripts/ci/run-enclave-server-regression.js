'use strict';

const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const live = require('./cloud-hypervisor-enclave-live-smoke');
const collector = require('./collect-enclave-smoke-debug.cjs');

const SERVER_IMAGE = 'docker.io/traefik/whoami@sha256:c4717a8d1f0134a7444e24f881160e033991f23027c6c5a9a3f8fd22e70d1d44';
const WRITABLE_PATH = '/var/tmp/awf-test';
const TMPFS_LIMIT = '32m';
const FORWARDED_HOST = 'regression.example.test';
const FORWARDED_FOR = '203.0.113.10';
const FORWARDED_HEADER = `for=${FORWARDED_FOR};proto=https`;
const BINARY_BODY = Buffer.from([0xff, 0, 0x80]);

function configuration(runtime, source, workDir) {
  if (runtime !== 'docker' || !/^[a-f0-9]{40}$/.test(source || '')) {
    throw new Error('Invalid server enclave regression selection');
  }
  return {
    enclaveDebugPublic: true,
    network: {
      isolation: true,
      allowDomains: ['github.com', 'githubusercontent.com'],
      topologyAttach: [live.GATEWAY_CONTAINER],
    },
    container: { imageTag: source },
    enclaves: [{
      server: {
        image: SERVER_IMAGE,
        runtime,
        port: 80,
        healthcheck: '/health',
        readiness_timeout: 30,
        writable_paths: [WRITABLE_PATH],
        receipts: true,
        limits: {
          tmpfs_limit: TMPFS_LIMIT,
          max_requests: 10,
          requests_per_second: 10,
          request_timeout_ms: 5000,
        },
      },
      timeout: 180,
    }],
    logging: {
      auditDir: path.join(path.dirname(workDir), 'audit'),
      proxyLogsDir: path.join(path.dirname(workDir), 'proxy-logs'),
    },
  };
}

function gateFailure(gate, reason, resultCode) {
  const error = new Error(`Server enclave regression ${gate} failed (${reason})`);
  error.gate = gate;
  error.reason = reason;
  if (resultCode) error.resultCode = resultCode;
  return error;
}

function validateServerContainer(container) {
  if (!container || typeof container !== 'object') {
    throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
  }
  const host = container.HostConfig || {};
  const ports = container.NetworkSettings?.Ports || {};
  const mounts = Array.isArray(container.Mounts) ? container.Mounts : [];
  const tmpfs = host.Tmpfs && typeof host.Tmpfs === 'object' ? host.Tmpfs : {};
  const hasNoNewPrivs = Array.isArray(host.SecurityOpt)
    && host.SecurityOpt.some(opt => opt === 'no-new-privileges' || String(opt).startsWith('no-new-privileges:'));
  const hasDropAll = Array.isArray(host.CapDrop) && host.CapDrop.includes('ALL');
  const busyboxOnly = mounts.length === 1
    && mounts[0]?.Source === '/usr/bin/busybox'
    && mounts[0]?.Destination === '/busybox'
    && mounts[0]?.RW === false;
  const tmpfsValid = ['/tmp', WRITABLE_PATH].every(mountPath => {
    const opts = String(tmpfs[mountPath] || '');
    return opts.includes(`size=${TMPFS_LIMIT}`) && opts.includes('noexec');
  });
  if (host.NetworkMode !== 'none'
    || Object.keys(ports).length !== 0
    || host.ReadonlyRootfs !== true
    || !hasDropAll
    || !hasNoNewPrivs
    || !busyboxOnly
    || !tmpfsValid) {
    throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
  }
}

function parseServerToolResponse(response, requestId) {
  if (!response || response.jsonrpc !== '2.0' || response.id !== requestId
    || response.error || !response.result || typeof response.result !== 'object') {
    throw gateFailure('result', 'parser-protocol', 'response-invalid');
  }
  const { content, structuredContent, isError } = response.result;
  if (!structuredContent || typeof structuredContent !== 'object' || Array.isArray(structuredContent)
    || !Array.isArray(content) || content.length !== 1 || content[0]?.type !== 'text'
    || content[0].text !== JSON.stringify(structuredContent)) {
    throw gateFailure('result', 'schema-validation', 'result-shape');
  }
  return { isError: isError === true, structured: structuredContent };
}

function validateHttpProbe(responses) {
  const initialHealth = parseServerToolResponse(responses.initialHealth, 3);
  if (initialHealth.isError || initialHealth.structured.status !== 200
    || !initialHealth.structured.receipt || typeof initialHealth.structured.receipt !== 'object') {
    throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
  }
  const setUnhealthy = parseServerToolResponse(responses.setUnhealthy, 4);
  if (setUnhealthy.isError || setUnhealthy.structured.status !== 200) {
    throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
  }
  const statefulHealth = parseServerToolResponse(responses.statefulHealth, 5);
  if (statefulHealth.isError || statefulHealth.structured.status !== 503) {
    throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
  }
  const forwarded = parseServerToolResponse(responses.forwardedHeaders, 6);
  const body = typeof forwarded.structured.body === 'string' ? forwarded.structured.body : '';
  if (forwarded.isError || forwarded.structured.status !== 200
    || !body.includes(`Host: ${FORWARDED_HOST}`)
    || !body.includes(`X-Forwarded-For: ${FORWARDED_FOR}`)
    || !body.includes(`Forwarded: ${FORWARDED_HEADER}`)) {
    throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
  }
  const blocked = parseServerToolResponse(responses.blockedHeader, 7);
  if (!blocked.isError || blocked.structured.status !== 'error'
    || blocked.structured.reason !== 'invalid_request') {
    throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
  }
  const binary = parseServerToolResponse(responses.binary, 8);
  const repeated = parseServerToolResponse(responses.repeated, 9);
  const hash = binary.structured.receipt?.requestSha256;
  if (!/^[a-f0-9]{64}$/.test(hash) || hash !== repeated.structured.receipt?.requestSha256) {
    throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
  }
  for (const reply of [binary, repeated]) {
    if (reply.isError || reply.structured.status !== 200 || reply.structured.bodyEncoding !== 'base64'
      || typeof reply.structured.body !== 'string'
      || !Buffer.from(reply.structured.body, 'base64').subarray(-BINARY_BODY.length).equals(BINARY_BODY)) {
      throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
    }
  }
  // Go's ServeMux redirects the unnormalized target before the health handler runs.
  const raw = parseServerToolResponse(responses.raw, 10);
  const invalid = parseServerToolResponse(responses.invalid, 11);
  if (raw.isError || raw.structured.status !== 301 || raw.structured.headers?.location !== '/health'
    || !invalid.isError || invalid.structured.reason !== 'invalid_request') {
    throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
  }
}

function assertCleanup(workDir, serverContainerId) {
  for (const target of [workDir, `${workDir}-chroot-home`]) {
    try { fs.lstatSync(target); }
    catch (error) {
      if (error.code === 'ENOENT') continue;
      throw gateFailure('awf-cleanup', 'io-error');
    }
    throw gateFailure('awf-cleanup', 'work-dir-present');
  }
  if (serverContainerId) {
    const remaining = execFileSync(
      'docker', ['ps', '-aq', '--filter', `id=${serverContainerId}`], { encoding: 'utf8' },
    ).trim();
    if (remaining) throw gateFailure('awf-cleanup', 'work-dir-present');
  }
}

async function main(environment = process.env) {
  const { RUNTIME: runtime = 'docker', SOURCE_SHA: source } = environment;
  if (process.getuid() !== 0 || runtime !== 'docker'
    || environment.GITHUB_ACTIONS !== 'true' || environment.RUNNER_ENVIRONMENT !== 'github-hosted') {
    throw new Error('Server enclave regression requires a hosted Linux runner with docker runtime');
  }
  const workspace = environment.GITHUB_WORKSPACE;
  const directory = fs.mkdtempSync(path.join(environment.RUNNER_TEMP, 'awf-enclave-server-regression-'));
  fs.chmodSync(directory, 0o700);
  const workDir = path.join(directory, 'work');
  const stop = path.join(workspace, '.awf-enclave-server-regression-stop');
  fs.mkdirSync(path.dirname(stop), { recursive: true, mode: 0o700 });
  fs.rmSync(stop, { force: true });
  const identity = `gh-aw-${environment.GITHUB_RUN_ID}-${environment.GITHUB_RUN_ATTEMPT}-enclave-server-regression`;
  const capability = randomBytes(32).toString('hex');
  const gatewayKey = randomBytes(36).toString('base64url');
  const ready = `AWF_DOCKER_PRIMARY_READY_${randomBytes(24).toString('hex')}`;
  const stdout = path.join(directory, 'awf.stdout.log');
  const stderr = path.join(directory, 'awf.stderr.log');
  const startupErrorFile = path.join(directory, 'proxy-logs', 'awf-startup-error.json');
  let stage = 'configuration';
  let gatewayStarted = false;
  let awf;
  let failure;
  let resultValidated = false;
  let serverContainerId;
  const errors = [];
  const finalization = {
    schemaVersion: 1, backend: runtime, agent: 'server', resultValidated: false,
    checks: Object.fromEntries(Object.keys(collector.FINALIZATION_REASONS)
      .map(gate => [gate, ['not-attempted', 'none']])),
    primaryFailure: null, secondaryFailures: [],
  };
  for (const gate of ['audit-presence', 'audit-schema', 'audit-invocation']) {
    finalization.checks[gate] = ['not-required', 'none'];
  }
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
    if (head !== source) throw new Error('Server enclave regression checkout does not match the shared main build');
    stage = 'gateway';
    const handoff = live.startGatewayFixture({
      gatewayEnv: path.join(directory, 'gateway.env'), gatewayKey, capability, identity,
      onStarted: () => { gatewayStarted = true; },
    });
    stage = 'configuration';
    const config = configuration(runtime, source, workDir);
    const configPath = path.join(directory, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify(config), { mode: 0o600, flag: 'wx' });
    const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
    stage = 'launch';
    awf = live.spawnAwf([
      path.join(workspace, 'dist/cli.js'), '--config', configPath,
      '--image-tag', source, '--skip-pull', '--work-dir', workDir, '--log-level', 'error',
      '--agent-timeout', '10', '--',
      `set -e; printf '%s\\n' ${quote(ready)}; while [ ! -f ${quote(stop)} ]; do sleep 1; done`,
    ], {
      ...environment,
      AWF_ENCLAVE_MCP_CAPABILITY: capability,
      AWF_ENCLAVE_MCP_GATEWAY_CONTAINER: live.GATEWAY_CONTAINER,
      AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT: handoff.endpoint,
      AWF_ENCLAVE_MCP_GATEWAY_IDENTITY: identity,
      AWF_ENCLAVE_MCP_READINESS_TIMEOUT_MS: '120000',
      MCP_GATEWAY_API_KEY: gatewayKey,
    }, stdout, stderr, 'enclave-server-regression');
    const diagnostic = { stage: 'enclave-server-regression', stderrFile: stderr, startupErrorFile };
    stage = 'broker';
    await live.waitForBroker(awf, 'awf-enclave-mcp-server', Date.now() + 5 * 60_000, diagnostic);
    stage = 'gateway-readiness';
    await live.waitForHostGatewayReadiness(awf, Date.now() + 150_000, diagnostic);
    stage = 'primary-readiness';
    await live.waitForDockerPrimaryReadiness(awf, Date.now() + 5 * 60_000, stdout, ready);
    stage = 'invocation';
    const initialized = await live.requestMcp(handoff.endpoint, gatewayKey, 1, 'initialize', {
      protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'awf-daily-enclave-server-regression', version: '1.0.0' },
    });
    live.assertProfileInitialize(initialized, 1);
    const tools = await live.requestMcp(handoff.endpoint, gatewayKey, 2, 'tools/list', {});
    live.assertProfileTools(tools, 'server-only', 2);
    stage = 'result';
    const ids = execFileSync(
      'docker', ['ps', '-q', '--filter', 'label=awf.enclave.server=true'], { encoding: 'utf8' },
    ).trim().split('\n').filter(Boolean);
    if (ids.length !== 1) throw gateFailure('result', 'expected-result-mismatch', 'probe-mismatch');
    serverContainerId = ids[0];
    const [inspected] = JSON.parse(execFileSync('docker', ['inspect', serverContainerId], { encoding: 'utf8' }));
    validateServerContainer(inspected);
    const call = (id, args) => live.requestMcp(handoff.endpoint, gatewayKey, id, 'tools/call', {
      name: 'enclave_http_request', arguments: args,
    });
    const initialHealth = await call(3, { path: '/health' });
    const setUnhealthy = await call(4, { path: '/health', method: 'POST', body: '503' });
    const statefulHealth = await call(5, { path: '/health' });
    const forwardedHeaders = await call(6, {
      path: '/',
      headers: {
        Host: FORWARDED_HOST,
        'X-Forwarded-For': FORWARDED_FOR,
        Forwarded: FORWARDED_HEADER,
      },
    });
    const blockedHeader = await call(7, {
      path: '/',
      headers: { 'Proxy-Authorization': 'Basic Zm9vOmJhcg==' },
    });
    const upload = { method: 'POST', path: '/', body: BINARY_BODY.toString('base64'), bodyEncoding: 'base64' };
    const binary = await call(8, upload);
    const repeated = await call(9, upload);
    const raw = await call(10, { path: '/./health', rawPath: true });
    const invalid = await call(11, { ...upload, body: 'not base64' });
    validateHttpProbe({
      initialHealth, setUnhealthy, statefulHealth, forwardedHeaders, blockedHeader, binary, repeated, raw, invalid,
    });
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
        agent: 'server', backend: runtime, failureStage: stage,
        ...(finalization.resultFailure ? { resultFailure: finalization.resultFailure } : {}),
        ...live.startupSnapshot(awf, reason, 'initial', 'server-only', stderr, startupErrorFile),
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
        try {
          assertCleanup(workDir, serverContainerId);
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
  if (errors.length) throw new AggregateError(errors, 'Server enclave regression failed; inspect protected public diagnostics');
}

if (require.main === module) main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});

module.exports = {
  SERVER_IMAGE, WRITABLE_PATH, TMPFS_LIMIT, FORWARDED_HOST, FORWARDED_FOR, FORWARDED_HEADER,
  configuration, validateServerContainer, parseServerToolResponse, validateHttpProbe, assertCleanup, main,
};
