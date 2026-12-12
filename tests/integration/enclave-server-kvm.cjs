// Use the compiled build so daily acceptance needs no development dependencies.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const { dirname, join } = require('node:path');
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

test('server enclave runs only in KVM and expires without another broker call', async () => {
  const [, , directory, image] = process.argv;
  assert.match(image, /^localhost:5000\/awf\/server@sha256:[a-f0-9]{64}$/);
  const config = {
    cloudHypervisor: primaryArtifacts(directory),
    enclaves: normalizeEnclavesConfig([{
      server: {
        image, runtime: 'cloud-hypervisor', port: 8080, healthcheck: '/health',
        writable_paths: ['/state'], receipts: true, readiness_timeout: 90,
        limits: { memory_limit: '1g', cpu_limit: '1', tmpfs_limit: '8m', pids_limit: 64, max_requests: 3 },
      },
      timeout: 150,
    }]),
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
    assert.equal(response.body, 'fixture.example 192.0.2.1');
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
