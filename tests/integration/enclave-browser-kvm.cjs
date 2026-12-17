// Use the compiled build so KVM acceptance needs no development dependencies.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const { join } = require('node:path');
const { test } = require('node:test');
const { CloudHypervisorApiClient } = require('../../dist/cloud-hypervisor/api-client');
const {
  CLOUD_HYPERVISOR_RUN_ROOT,
} = require('../../dist/cloud-hypervisor/manager-types');
const { verifySignedHttpReceipt } = require('../../dist/enclave/http-receipt');
const { generateEnclaveRunId, resolveEnclavePaths } = require('../../dist/enclave/paths');
const { startServerEnclave, stopServerEnclave } = require('../../dist/enclave/server-lifecycle');
const { normalizeEnclavesConfig } = require('../../dist/parsers/enclave-parser');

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

function unixPost(socketPath, reqPath, body) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = http.request({
      socketPath,
      method: 'POST',
      path: reqPath,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, json: text ? JSON.parse(text) : undefined });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const [, , directory, serverImage, browserImage] = process.argv;
assert.match(serverImage, /^localhost:5000\/awf\/server@sha256:[a-f0-9]{64}$/);
assert.match(browserImage, /^localhost:5000\/awf\/browser@sha256:[a-f0-9]{64}$/);

const server = {
  image: serverImage,
  runtime: 'cloud-hypervisor',
  port: 8080,
  healthcheck: '/health',
  writable_paths: ['/state'],
  receipts: true,
  readiness_timeout: 90,
  limits: { memory_limit: '1g', cpu_limit: '1', tmpfs_limit: '8m', pids_limit: 64 },
  browser: {
    image: browserImage,
    runtime: 'cloud-hypervisor',
    readiness_timeout: 90,
    receipts: true,
    redact_headers: ['authorization', 'cookie', 'x-secret-token'],
    limits: {
      memory_limit: '1g',
      cpu_limit: '1',
      pids_limit: 128,
      tmpfs_limit: '8m',
      shm_limit: '16m',
      max_requests: 32,
    },
  },
};

test('paired server + browser enclaves isolate in separate KVM VMs behind the receipt-signing proxy', async () => {
  const workDir = fs.mkdtempSync('/tmp/awf-browser-kvm-');
  const config = {
    cloudHypervisor: primaryArtifacts(directory),
    enclaves: normalizeEnclavesConfig([{ server, timeout: 180 }]),
    workDir,
  };
  const paths = resolveEnclavePaths(workDir, workDir);
  const browserSocket = join(paths.hostExecutorDir, 'browser.sock');
  const runId = generateEnclaveRunId();
  fs.mkdirSync(paths.root, { mode: 0o700 });
  fs.writeFileSync(paths.runIdPath, runId);

  try {
    await startServerEnclave(config, paths);

    const sockets = fs.globSync(join(CLOUD_HYPERVISOR_RUN_ROOT, '**/api.socket'));
    assert.equal(sockets.length, 2, 'expected separate server and browser Cloud Hypervisor VMs');
    const vmInfos = await Promise.all(sockets.map(async socketPath => {
      const vm = new CloudHypervisorApiClient({ socketPath });
      const info = await vm.vmInfo();
      assert.equal(info.state, 'Running');
      assert.deepEqual(info.config.net ?? [], [], 'enclave VM must have zero external NICs');
      assert.deepEqual(info.config.fs ?? [], [], 'enclave VM must have zero virtiofs shares');
      assert.equal(info.config.disks.length, 2);
      assert.ok(info.config.disks.every(disk => disk.readonly));
      return info;
    }));
    assert.notEqual(vmInfos[0].config.vsock.socket, vmInfos[1].config.vsock.socket);
    assert.equal(execFileSync('docker', ['ps', '-aq', '--filter', `ancestor=${serverImage}`], { encoding: 'utf8' }), '');
    assert.equal(execFileSync('docker', ['ps', '-aq', '--filter', `ancestor=${browserImage}`], { encoding: 'utf8' }), '');

    // Verify guest-level isolation inside the browser microVM.
    const iso = await unixPost(browserSocket, '/action', { action: 'isolation' });
    assert.equal(iso.status, 200);
    assert.equal(iso.json.result.isolation, 'ok');

    // Verify Browser -> mandatory proxy -> Target Server succeeds with signed Ed25519 receipt.
    const secretSentinel = 'browser-enclave-secret-header-value';
    const postRes = await unixPost(browserSocket, '/action', {
      action: 'fetch',
      method: 'POST',
      url: 'http://127.0.0.1:8080/echo',
      headers: {
        Authorization: `Bearer ${secretSentinel}`,
        'X-Secret-Token': secretSentinel,
      },
      body: runId,
    });
    assert.equal(postRes.status, 200);
    assert.equal(postRes.json.result.status, 200);
    assert.equal(postRes.json.result.body, runId);
    assert.equal(postRes.json.receipts.length, 1);

    const publicKeyPem = fs.readFileSync(join(paths.auditDir, 'browser-receipt-public-key.pem'), 'utf8');
    const receipt = postRes.json.receipts[0];
    assert.equal(receipt.schema, 'awf-enclave-http-receipt-v1');
    assert.equal(receipt.actionId, postRes.json.actionId);
    assert.equal(receipt.method, 'POST');
    assert.equal(receipt.status, 200);
    assert.equal(receipt.origin, 'http://127.0.0.1:8080');
    assert.equal(verifySignedHttpReceipt(receipt, publicKeyPem), true);
    assert.equal(verifySignedHttpReceipt({ ...receipt, status: 500 }, publicKeyPem), false);

    // Verify spoofed Host header is rejected with 403.
    const spoofedHost = await unixPost(browserSocket, '/action', {
      action: 'fetch',
      url: 'http://127.0.0.1:8080/echo',
      headers: { Host: 'evil.example' },
    });
    assert.equal(spoofedHost.status, 200);
    assert.equal(spoofedHost.json.result.status, 403);

    // Verify proxy blocks external domains, IMDS, wrong loopback ports, off-origin redirects, and CONNECT.
    for (const blockedUrl of [
      'http://example.com/',
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:9999/',
      'http://127.0.0.1:8080/redirect-off-origin',
    ]) {
      const blocked = await unixPost(browserSocket, '/action', { action: 'fetch', url: blockedUrl });
      assert.equal(blocked.status, 200);
      assert.equal(blocked.json.result.status, 403, `expected 403 for ${blockedUrl}`);
    }
    const connectProbe = await unixPost(browserSocket, '/action', { action: 'connect', target: 'example.com:443' });
    assert.equal(connectProbe.status, 200);
    assert.match(connectProbe.json.result.statusLine, /^HTTP\/1\.1 403\b/);

    // Verify audit JSONL records requests and never leaks redacted header values.
    const auditText = fs.readFileSync(join(paths.auditDir, 'browser-http-audit.jsonl'), 'utf8');
    assert.ok(auditText.includes('/echo'));
    assert.ok(!auditText.includes(secretSentinel), 'redacted header sentinel leaked into audit log');
    assert.ok(auditText.includes('[REDACTED]'));
  } finally {
    await stopServerEnclave(config);
    assert.deepEqual(fs.globSync(join(CLOUD_HYPERVISOR_RUN_ROOT, '**/api.socket')), []);
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});
