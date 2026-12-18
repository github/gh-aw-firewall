import { spawn, type ChildProcess } from 'child_process';
import execa from 'execa';
import type { CloudHypervisorNonDockerHostToolPaths } from '../cloud-hypervisor/preflight';
import { getAwfDockerBinary } from '../docker-host';
import { logger } from '../logger';
import { expiryLabel, serverLabel } from './server-container';
import {
  dockerArgs, dockerEnv, isMissingContainer, remainingTimeout, watchdogEnv, type DockerTarget,
} from './server-docker-target';

const watchdogCreateGraceSeconds = 300;

export async function sweepExpiredServerContainers(target: DockerTarget, deadline: number): Promise<void> {
  const listed = await execa(getAwfDockerBinary(), dockerArgs(target, [
    'ps', '-aq', '--no-trunc', '--filter', `label=${serverLabel}=true`,
  ]), { env: dockerEnv(target), reject: false, timeout: remainingTimeout(deadline, 30_000) });
  if (listed.exitCode !== 0) throw new Error('Failed to list orphaned server enclave containers');
  const ids = listed.stdout.split(/\s+/).filter((id) => /^[a-f0-9]{64}$/.test(id));
  for (const id of ids) {
    const inspected = await execa(getAwfDockerBinary(), dockerArgs(target, [
      'inspect', '--format', `{{json .Config.Labels}}`, id,
    ]), { env: dockerEnv(target), reject: false, timeout: remainingTimeout(deadline, 30_000) });
    if (inspected.exitCode !== 0) throw new Error('Failed to inspect orphaned server enclave container');
    let labels: Record<string, unknown> | undefined;
    try {
      labels = JSON.parse(inspected.stdout) as Record<string, unknown>;
    } catch {
      continue;
    }
    const expiry = labels?.[expiryLabel];
    if (labels?.[serverLabel] !== 'true' || typeof expiry !== 'string' || !/^\d+$/.test(expiry)
      || Number(expiry) > Date.now()) continue;
    const removed = await execa(getAwfDockerBinary(), dockerArgs(target, ['rm', '-f', id]), {
      env: dockerEnv(target), reject: false, timeout: remainingTimeout(deadline, 30_000),
    });
    if (removed.exitCode !== 0 && !isMissingContainer(removed.stderr)) {
      throw new Error('Failed to remove expired server enclave container');
    }
  }
}

export async function startExpiryWatchdog(
  runId: string,
  expiresAt: number,
  target: DockerTarget,
  registryModule: string,
  tools?: CloudHypervisorNonDockerHostToolPaths,
  browserRunId?: string,
): Promise<ChildProcess> {
  const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  const watchdogScript = `
const { spawnSync } = require('child_process');
const grace = Number(process.argv[1]);
const seconds = Number(process.argv[2]);
const docker = process.argv[3];
const endpoint = process.argv[4];
const runId = process.argv[5];
const expiresAt = process.argv[6];
const owner = Number(process.argv[7]);
const tools = process.argv[8] && JSON.parse(process.argv[8]);
let registry = tools && new (require(process.argv[9]).DurableCloudHypervisorCleanupRegistry)();
const browserRunId = process.argv[10] || '';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  process.stdout.write('READY');
  if (registry) {
    while (process.ppid === owner && Date.now() < Number(expiresAt)) await sleep(1000);
  } else if (seconds > 0) await sleep(seconds * 1000);
  let empty = 0;
  let expiryGrace = false;
  while (true) {
    if (registry && !expiryGrace && Date.now() >= Number(expiresAt) && process.ppid === owner) {
      expiryGrace = true;
      await sleep(8000);
    }
    if (registry && Date.now() >= Number(expiresAt)) {
      let serverFound = false;
      let browserFound = false;
      let reaperFailed = false;
      if (browserRunId) {
        try {
          browserFound = await registry.reapExpiredBrowserRun(
            browserRunId, Number(expiresAt), tools.ip, tools.umount, tools,
          );
        } catch {
          reaperFailed = true;
        }
      }
      try {
        serverFound = await registry.reapExpiredServerRun(
          runId, Number(expiresAt), tools.ip, tools.umount, tools,
        );
      } catch {
        reaperFailed = true;
      }
      if (!reaperFailed && !serverFound && !browserFound) registry = undefined;
    } else if (registry && process.ppid !== owner) {
      try {
        await registry.reapPending(tools.ip, tools.umount, tools);
        registry = undefined;
      } catch {}
    }
    let found = 0;
    try {
      const listed = spawnSync(docker, [
        '--host', endpoint,
        'ps', '-aq', '--no-trunc',
        '--filter', 'label=awf.enclave.server=true',
        '--filter', \`label=awf.enclave.run=\${runId}\`,
        '--filter', \`label=awf.enclave.expires-at=\${expiresAt}\`,
      ], { encoding: 'utf8' });
      if (listed.status === 0) {
        const ids = (listed.stdout || '').split(/\\s+/).filter(Boolean);
        for (const id of ids) {
          if (!/^[0-9a-f]+$/.test(id)) continue;
          found = 1;
          spawnSync(docker, ['--host', endpoint, 'rm', '-f', id]);
        }
      }
    } catch {}
    if (found === 0 && !registry) {
      empty += 1;
      if (empty >= grace) process.exit(0);
    } else {
      empty = 0;
    }
    await sleep(1000);
  }
})();
`;
  const child = spawn(process.execPath, [
    '-e',
    watchdogScript,
    String(watchdogCreateGraceSeconds),
    String(seconds),
    getAwfDockerBinary(),
    target.endpoint,
    runId,
    String(expiresAt),
    ...(tools ? [String(process.pid), JSON.stringify(tools), registryModule, ...(browserRunId ? [browserRunId] : [])] : []),
  ], {
    detached: true,
    env: watchdogEnv(target),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  child.on('error', (error) => logger.error('Server enclave expiry watchdog failed', error));
  await new Promise<void>((resolve, reject) => {
    let ready = false;
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!ready) reject(new Error(`Server enclave expiry watchdog exited before readiness (${code})`));
    });
    child.stdout?.once('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('READY')) {
        ready = true;
        resolve();
        child.stdout?.destroy();
      }
    });
  });
  child.unref();
  return child;
}

export function stopExpiryWatchdog(child: ChildProcess | undefined): void {
  if (!child?.pid || child.exitCode !== null || process.platform === 'win32') return;
  try {
    // detached=true gives the watcher its own process group, including sleep.
    process.kill(-child.pid, 'SIGTERM');
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

export function assertExpiryWatchdogRunning(child: ChildProcess | undefined): asserts child is ChildProcess {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    throw new Error('Server enclave expiry watchdog is not running');
  }
}
