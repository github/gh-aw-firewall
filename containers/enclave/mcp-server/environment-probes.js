'use strict';

const fs = require('fs');
const probe = require('./startup-probe-ids.v1.json');

const PROBE_TIMEOUT_MS = 250;
const PROBE_TARGETS = {
  [probe.capability]: ['/run/awf-enclave-mcp/auth-token', 'file', 'read'],
  [probe.auditDirectory]: ['/var/log/awf-enclave', 'directory', 'write'],
  [probe.controlDirectory]: ['/run/awf-enclave-mcp-control', 'directory', 'write'],
  [probe.readyFileParent]: ['/run/awf-enclave-mcp-control', 'directory', 'write'],
  [probe.seedMap]: ['/srv/awf/seed-map.json', 'file', 'read'],
  [probe.seedDirectory]: ['/srv/awf/seeds', 'directory', 'read'],
  [probe.agentId]: ['/run/awf-enclave-mcp/github-agent-id', 'file', 'read'],
  [probe.hostExecutorSocket]: ['/run/awf-enclave-host-executor/executor.sock', 'socket', 'connect'],
  [probe.serverSocket]: ['/run/awf-server/http.sock', 'socket', 'connect'],
  [probe.browserSocket]: ['/run/awf-server/browser.sock', 'socket', 'connect'],
  [probe.hostExecutorCapability]: ['/run/awf-enclave-host-executor/capability', 'file', 'read'],
  [probe.delegationChannel]: ['/run/awf-enclave-delegation', 'directory', 'read'],
  [probe.dockerSocket]: ['/var/run/docker.sock', 'socket', 'connect'],
  [probe.scriptSeccomp]: ['/opt/awf/script-seccomp.json', 'file', 'read'],
  [probe.agentSeccomp]: ['/opt/awf/enclave-seccomp.json', 'file', 'read'],
  [probe.nodeExecutable]: [process.execPath, 'file', 'execute'],
  [probe.dockerExecutable]: ['/usr/bin/docker', 'file', 'execute'],
};

function withTimeout(promise, timeoutMs) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(value => ({ value }), error => ({ error: error?.code })),
    new Promise(resolve => {
      timer = setTimeout(() => resolve({ timedOut: true }), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

function modeBucket(mode) {
  if (!Number.isInteger(mode)) return 'unknown';
  if ((mode & 0o077) === 0) return 'owner-only';
  if ((mode & 0o007) !== 0) return 'world-accessible';
  return 'group-accessible';
}

function ownerBucket(uid, effectiveUid) {
  if (!Number.isInteger(uid) || !Number.isInteger(effectiveUid)) return 'unknown';
  if (uid === 0) return 'root';
  if (uid === effectiveUid) return 'effective-user';
  return 'other';
}

function fileType(stat) {
  if (stat.isFile()) return 'file';
  if (stat.isDirectory()) return 'directory';
  if (stat.isSocket()) return 'socket';
  if (stat.isSymbolicLink()) return 'symlink';
  return 'other';
}

async function probeTarget(id, target, expectedType, access, filesystem = fs, timeoutMs = PROBE_TIMEOUT_MS) {
  const unknown = {
    id, presence: 'unknown', observedType: 'unknown', expectedType,
    owner: 'unknown', mode: 'unknown', access: 'unknown', shape: 'unknown',
  };
  const observed = await withTimeout(filesystem.promises.lstat(target), timeoutMs);
  if (observed?.timedOut) return { ...unknown, reason: 'timeout' };
  if (observed?.error === 'ENOENT' || observed?.error === 'ENOTDIR') {
    return { ...unknown, presence: 'absent', reason: 'missing', shape: 'unexpected' };
  }
  if (observed?.error === 'EACCES' || observed?.error === 'EPERM') {
    return { ...unknown, reason: 'denied' };
  }
  if (observed?.error) return { ...unknown, reason: 'unavailable' };
  const stat = observed.value;
  const observedType = fileType(stat);
  const accessCheck = observedType === 'symlink'
    ? Promise.resolve({ value: 'unknown' })
    : access === 'connect'
    ? Promise.resolve({ value: 'not-applicable' })
    : withTimeout(filesystem.promises.access(
      target,
      (access === 'write' ? filesystem.constants.W_OK
        : access === 'execute' ? filesystem.constants.X_OK : filesystem.constants.R_OK),
    ).then(() => 'allowed', error => error?.code === 'ENOENT' ? 'missing' : 'denied'), timeoutMs);
  const result = await accessCheck;
  return {
    id,
    presence: 'present',
    observedType,
    expectedType,
    owner: ownerBucket(stat.uid, typeof process.getuid === 'function' ? process.getuid() : undefined),
    mode: modeBucket(stat.mode),
    access: result?.timedOut ? 'unknown' : result?.value ?? 'unknown',
    shape: observedType === expectedType ? 'expected' : 'unexpected',
    ...(observedType === 'symlink' ? { reason: 'symlink' }
      : result?.timedOut ? { reason: 'timeout' } : result?.error ? { reason: 'unavailable' } : {}),
  };
}

function selectedProbeIds(environment) {
  const ids = [probe.capability, probe.auditDirectory, probe.controlDirectory, probe.readyFileParent, probe.nodeExecutable];
  const scriptEnabled = environment.AWF_ENCLAVE_SCRIPT_ENABLED === 'true';
  const agentEnabled = environment.AWF_ENCLAVE_AGENT_ENABLED === 'true';
  const scriptBackend = scriptEnabled ? environment.AWF_ENCLAVE_BACKEND : undefined;
  const agentBackend = agentEnabled ? environment.AWF_ENCLAVE_AGENT_BACKEND : undefined;
  const usesContainerExecutor = [scriptBackend, agentBackend].some(
    backend => backend === 'gvisor',
  );
  if (environment.AWF_ENCLAVE_SERVER_SOCKET) ids.push(probe.serverSocket);
  else if (environment.AWF_ENCLAVE_SEED_MAP_ENABLED !== 'false') ids.push(probe.seedMap);
  if (environment.AWF_ENCLAVE_BROWSER_SOCKET) ids.push(probe.browserSocket);
  if (usesContainerExecutor) {
    ids.push(probe.dockerSocket, probe.dockerExecutable);
    if (environment.AWF_ENCLAVE_SEED_MAP_ENABLED !== 'false') ids.push(probe.seedDirectory);
    if (scriptBackend === 'gvisor') ids.push(probe.scriptSeccomp);
    if (agentBackend === 'gvisor') ids.push(probe.agentSeccomp);
  }
  if (agentBackend === 'gvisor' && environment.AWF_ENCLAVE_AGENT_GITHUB_ENABLED === 'true') ids.push(probe.agentId);
  if ([scriptBackend, agentBackend].some(backend => backend === 'docker' || backend === 'cloud-hypervisor')) {
    ids.push(probe.hostExecutorSocket, probe.hostExecutorCapability);
  }
  if (agentBackend === 'gvisor' && environment.AWF_ENCLAVE_AGENT_DYNAMIC_ENABLED === 'true') ids.push(probe.delegationChannel);
  return ids;
}

async function probeStartupEnvironment(environment = process.env, filesystem = fs, timeoutMs = PROBE_TIMEOUT_MS) {
  const observations = await Promise.all(selectedProbeIds(environment).map(async id => {
    const [target, expectedType, access] = PROBE_TARGETS[id];
    try {
      return await probeTarget(id, target, expectedType, access, filesystem, timeoutMs);
    } catch {
      return {
        id, presence: 'unknown', observedType: 'unknown', expectedType,
        owner: 'unknown', mode: 'unknown', access: 'unknown', shape: 'unknown', reason: 'unavailable',
      };
    }
  }));
  return {
    effectiveUid: typeof process.getuid === 'function' ? process.getuid() : null,
    effectiveGid: typeof process.getgid === 'function' ? process.getgid() : null,
    probes: observations,
  };
}

module.exports = {
  PROBE_TIMEOUT_MS,
  probeStartupEnvironment,
  probeTarget,
  selectedProbeIds,
};
