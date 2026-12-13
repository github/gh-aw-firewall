// Use the compiled build so daily acceptance needs no development dependencies.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const { basename, dirname, join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: sleep } = require('node:timers/promises');
const { CloudHypervisorApiClient } = require('../../dist/cloud-hypervisor/api-client');
const {
  CLOUD_HYPERVISOR_RUN_ROOT, CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT,
} = require('../../dist/cloud-hypervisor/manager-types');
const { generateEnclaveRunId, resolveEnclavePaths } = require('../../dist/enclave/paths');
const { startServerEnclave, stopServerEnclave } = require('../../dist/enclave/server-lifecycle');
const { normalizeEnclavesConfig } = require('../../dist/parsers/enclave-parser');
const { createServerHandler } = require('../../containers/enclave/mcp-server/server-http');

function primaryArtifacts(directory) {
  const pins = new Map(fs.readFileSync(join(directory, 'SHA256SUMS'), 'utf8').trim().split('\n')
    .map(line => line.split('  ').reverse()));
  return {
    previewEnabled: true, mountPolicy: 'workspace-only',
    cloudHypervisorBinary: join(directory, 'cloud-hypervisor'),
    kernelPath: join(directory, 'vmlinux.bin'),
    rootfsPath: join(directory, 'rootfs.ext4'),
    supervisorPath: join(directory, 'awf-supervisor'),
    developmentAllowUnattestedArtifacts: true,
    sha256: {
      cloudHypervisor: pins.get('cloud-hypervisor'), virtiofsd: pins.get('virtiofsd'),
      kernel: pins.get('vmlinux.bin'), rootfs: pins.get('rootfs.ext4'), supervisor: pins.get('awf-supervisor'),
    },
    vcpuCount: 2, memoryMib: 512, apiTimeoutMs: 5000,
  };
}

const [, , directory, image, mode] = process.argv;
assert.match(image, /^localhost:5000\/awf\/server@sha256:[a-f0-9]{64}$/);
const server = {
  image, runtime: 'cloud-hypervisor', port: 8080, healthcheck: '/health',
  writable_paths: ['/state'], receipts: true, readiness_timeout: 90,
  limits: { memory_limit: '1g', cpu_limit: '1', tmpfs_limit: '8m', pids_limit: 64, max_requests: 3 },
};

test('server enclave runs only in KVM and expires without another broker call', async () => {
  const config = {
    cloudHypervisor: primaryArtifacts(directory),
    enclaves: normalizeEnclavesConfig([{ server, timeout: 150 }]),
    workDir: fs.mkdtempSync('awf-server-'),
  };
  const paths = resolveEnclavePaths(config.workDir, config.workDir);
  const socket = join(paths.hostExecutorDir, 'http.sock');
  const handler = createServerHandler(socket);
  const runId = generateEnclaveRunId();
  fs.mkdirSync(paths.root, { mode: 0o700 });
  fs.writeFileSync(paths.runIdPath, runId);
  const snapshots = () => fs.globSync(join(CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT, 'run-*'));
  const baseline = snapshots();
  const started = Date.now();
  try {
    await startServerEnclave(config, paths);
    const sockets = fs.globSync(join(CLOUD_HYPERVISOR_RUN_ROOT, '**/api.socket'));
    assert.equal(sockets.length, 1);
    const vm = new CloudHypervisorApiClient({ socketPath: sockets[0] });
    const { pid } = await vm.ping();
    const info = await vm.vmInfo();
    assert.equal(info.state, 'Running');
    assert.equal(info.config.memory.size, 1024 ** 3);
    assert.equal(info.config.cpus.boot_vcpus, 1);
    assert.deepEqual(info.config.net ?? [], []);
    assert.deepEqual(info.config.fs ?? [], []);
    assert.equal(info.config.disks.length, 2);
    assert.ok(info.config.disks.every(disk => disk.readonly));
    assert.ok(fs.statSync(info.config.vsock.socket).isSocket());
    assert.equal(execFileSync('docker', ['ps', '-aq', '--filter', `ancestor=${image}`], { encoding: 'utf8' }), '');

    const request = async args => (await handler.handle(args)).structuredContent;
    assert.equal((await request({ path: '/isolation' })).body, 'ok');
    assert.equal((await request({ path: '/state', headers: { Connection: 'close' } })).reason, 'invalid_request');
    const response = await request({
      path: '/state', method: 'POST', body: runId,
      headers: { Host: 'fixture.example', 'X-Forwarded-For': '192.0.2.1' },
    });
    assert.equal(response.body, 'headers verified');
    assert.equal(response.receipt.image, image);
    assert.equal(response.receipt.method, 'POST');
    assert.equal(response.receipt.status, 200);
    assert.match(response.receipt.requestSha256, /^[a-f0-9]{64}$/);
    assert.match(response.receipt.responseSha256, /^[a-f0-9]{64}$/);
    assert.equal((await request({ path: '/state' })).body, runId);
    assert.equal((await request({ path: '/state' })).reason, 'quota_exhausted');

    // Do not explicitly stop or request again until the expiry timer has
    // independently removed the VM, disks, sockets and artifact snapshots.
    const remaining = () => [
      socket, join(paths.root, 'server-instance.json'), dirname(sockets[0]),
      ...(pid ? [`/proc/${pid}`] : []),
      info.config.vsock.socket, ...info.config.disks.map(disk => disk.path),
      ...snapshots().filter(path => !baseline.includes(path)),
    ].filter(path => fs.existsSync(path));
    while (remaining().length && Date.now() - started < 180_000) await sleep(500);
    assert.deepEqual(remaining(), []);
    assert.ok(Date.now() - started >= config.enclaves.server.timeout * 1000, 'VM stopped before its TTL');
    assert.equal((await request({ path: '/state' })).reason, 'request_failed');
  } finally {
    handler.close();
    await stopServerEnclave(config);
    fs.rmSync(config.workDir, { recursive: true });
  }
});

// The daily server-only job ships the compiled runtime without the gateway fixture.
test('CLI runs primary and HTTP server in separate VMs behind the gateway', { skip: mode !== '--unified' }, async () => {
  const live = require('../../scripts/ci/cloud-hypervisor-enclave-live-smoke');
  const root = fs.mkdtempSync('/tmp/awf-server-kvm-');
  const workspace = join(root, 'workspace');
  const configPath = join(root, 'config.json');
  const identity = `gh-aw-server-${randomBytes(16).toString('hex')}`;
  const gatewayKey = randomBytes(36).toString('base64url');
  const capability = randomBytes(32).toString('hex');
  const guestRequest = [
    'import http.client,json,os',
    `conn=http.client.HTTPConnection("${live.GATEWAY_CONTAINER}",8080,timeout=15)`,
    'payload=json.dumps({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"enclave_http_request","arguments":{"path":"/isolation"}}})',
    'conn.request("POST","/mcp/awf-enclave",payload,{"content-type":"application/json"})',
    'response=conn.getresponse(); assert response.status == 404; response.read(); conn.close()',
    `conn=http.client.HTTPConnection("${live.GATEWAY_CONTAINER}",8080,timeout=15)`,
    'conn.request("POST","/mcp/awf-enclave",payload,{"content-type":"application/json","authorization":os.environ["MCP_GATEWAY_API_KEY"]})',
    'response=conn.getresponse(); assert response.status == 200',
    'result=json.loads(response.read()); assert result["jsonrpc"] == "2.0" and result["id"] == 1',
    'content=result["result"]["structuredContent"]; assert content["body"] == "ok"',
    `assert content["receipt"]["image"] == ${JSON.stringify(image)}`,
  ].join('; ');
  const sockets = () => fs.globSync(join(CLOUD_HYPERVISOR_RUN_ROOT, '**/api.socket'));
  let gatewayStarted = false;
  let awf;
  try {
    fs.mkdirSync(workspace, { mode: 0o755 });
    const { endpoint } = live.startGatewayFixture({
      gatewayEnv: join(root, 'gateway.env'), gatewayKey, capability, identity,
      onStarted: () => { gatewayStarted = true; },
    });
    fs.writeFileSync(configPath, JSON.stringify({
      network: { isolation: true, allowDomains: ['example.com'], topologyAttach: [live.GATEWAY_CONTAINER] },
      container: { containerRuntime: 'cloud-hypervisor' },
      cloudHypervisor: { ...primaryArtifacts(directory), vcpuCount: 1, memoryMib: 768 },
      enclaves: [{ server, timeout: 360 }],
      logging: { auditDir: join(root, 'audit'), proxyLogsDir: join(root, 'proxy-logs') },
    }));
    awf = live.spawnAwf([
      require.resolve('../../dist/cli.js'), '--config', configPath, '--skip-pull', '--image-tag', 'latest',
      '--work-dir', join(root, 'work'), '--agent-timeout', '6', '--env', `MCP_GATEWAY_API_KEY=${gatewayKey}`, '--',
      'set -eu; test ! -S /run/awf-server/http.sock; test ! -e /state; '
        + `test -z "\${AWF_ENCLAVE_MCP_CAPABILITY:-}"; python3 -c '${guestRequest}'; echo primary-ready; `
        + 'while [ ! -f /workspace/stop ]; do sleep 1; done',
    ], {
      ...process.env, GITHUB_WORKSPACE: workspace,
      AWF_ENCLAVE_MCP_GATEWAY_CONTAINER: live.GATEWAY_CONTAINER,
      AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT: endpoint, AWF_ENCLAVE_MCP_GATEWAY_IDENTITY: identity,
      AWF_ENCLAVE_MCP_CAPABILITY: capability, MCP_GATEWAY_API_KEY: gatewayKey,
      OPENAI_API_KEY: randomBytes(32).toString('hex'),
    }, join(root, 'stdout'), join(root, 'stderr'), 'server-only');
    const deadline = Date.now() + 300_000;
    while (!fs.readFileSync(join(root, 'stdout'), 'utf8').includes('primary-ready')) {
      assert.ok(awf.exitCode === null && !awf.signalCode && Date.now() < deadline, 'Primary did not start');
      await sleep(500);
    }
    const guests = await Promise.all(sockets().map(async socketPath => {
      const client = new CloudHypervisorApiClient({ socketPath });
      const runId = basename(dirname(socketPath));
      const journal = join(CLOUD_HYPERVISOR_RUN_ROOT, 'pending-cleanup', `${runId}.json`);
      const record = JSON.parse(fs.readFileSync(journal, 'utf8'));
      assert.equal(record.owner.pid, awf.pid);
      assert.equal(record.paths.runDirectory, dirname(socketPath));
      const vmm = record.processes.vmm;
      assert.equal(vmm.state, 'live');
      const { processMatches } = require('../../dist/cloud-hypervisor/cleanup-process');
      assert.ok(await processMatches(fs.promises, vmm.identity, vmm));
      const info = await client.vmInfo();
      assert.equal(info.state, 'Running');
      return { pid: vmm.identity.pid, kind: record.workload.kind, config: info.config, journal };
    }));
    assert.equal(guests.length, 2);
    assert.notEqual(guests[0].pid, guests[1].pid);
    const isolated = guests.find(guest => guest.kind === 'server-enclave');
    const primary = guests.find(guest => guest.kind === 'primary-agent');
    assert.ok(primary?.config.net?.length && primary.config.fs?.length);
    assert.ok(isolated);
    assert.deepEqual(isolated.config.net ?? [], []);
    assert.deepEqual(isolated.config.fs ?? [], []);
    assert.notEqual(isolated.config.vsock.socket, primary.config.vsock.socket);
    fs.writeFileSync(join(workspace, 'stop'), '');
    await live.stopAwf(awf);
    assert.equal(awf.exitCode, 0);
    assert.deepEqual(sockets(), []);
    for (const { pid, journal } of guests) {
      assert.ok(!fs.existsSync(`/proc/${pid}`));
      assert.ok(!fs.existsSync(journal));
    }
  } finally {
    try {
      if (awf) await live.stopAwf(awf, 0, 30_000);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      if (gatewayStarted) assert.ok(live.removeGatewayFixture(identity));
    }
  }
});
