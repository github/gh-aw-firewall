import type { ChildProcess } from 'child_process';
import { once } from 'events';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import type { Server } from 'http';
import { join } from 'path';
import type { Writable } from 'stream';
import { setTimeout as sleep } from 'timers/promises';
import execa from 'execa';
import { getAwfDockerBinary } from '../docker-host';
import { logger } from '../logger';
import type { WrapperConfig } from '../types';
import { readEnclaveRunId, type EnclavePaths } from './paths';
import type { CloudHypervisorNonDockerHostToolPaths } from '../cloud-hypervisor/preflight';
import { startServerVm } from './server-cloud-hypervisor';
import { stageServerImage } from './server-oci';
import { validateEnclaveServer } from './preflight-server';
import { createContainer, expiryLabel, exportServerImageToStream, prepareImage, serverLabel } from './server-container';
import {
  dockerArgs, dockerEnv, isMissingContainer, prepareDockerConfig, remainingTimeout, resolveDockerTarget, type DockerTarget,
} from './server-docker-target';
import {
  assertExpiryWatchdogRunning, startExpiryWatchdog, stopExpiryWatchdog, sweepExpiredServerContainers,
} from './server-expiry-watchdog';
import { ServerHttpBroker, type ServerHttpConnectResult } from './server-http';
import { connect, listener } from './server-http-listener';

export { DurableCloudHypervisorCleanupRegistry } from '../cloud-hypervisor/cleanup-registry';
export { exportServerImageToStream } from './server-container';

const active = new Map<string, { stop: () => Promise<void>; ready: (config: WrapperConfig) => Promise<boolean> }>();

interface ServerInstanceMetadata {
  version: 1;
  runId: string;
  expiresAt: number;
  containerId?: string;
}

function metadataPath(paths: EnclavePaths): string {
  return join(paths.root, 'server-instance.json');
}

function writeMetadata(paths: EnclavePaths, metadata: ServerInstanceMetadata): void {
  const target = metadataPath(paths);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
  renameSync(temporary, target);
}

export async function startServerEnclave(config: WrapperConfig, paths: EnclavePaths): Promise<void> {
  const server = config.enclaves?.server;
  const runId = readEnclaveRunId(paths);
  if (!server?.enabled || !runId || active.has(config.workDir)) throw new Error('Invalid server enclave run');
  if (server.runtime !== 'docker') {
    const errors: string[] = [];
    validateEnclaveServer(server, errors);
    if (errors.length) throw new Error(errors.join('; '));
  }
  if (config.dockerHostPathPrefix && config.dockerHostPathPrefix !== '/') {
    throw new Error('Server enclaves require a local Docker daemon');
  }
  const expiresAt = Date.now() + server.timeout * 1000;
  mkdirSync(paths.root, { mode: 0o700, recursive: true });
  mkdirSync(paths.hostExecutorDir, { mode: 0o700, recursive: true });
  const dockerConfig = prepareDockerConfig(paths);
  let socket: Server | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | undefined;
  const metadata: ServerInstanceMetadata = { version: 1, runId, expiresAt };
  writeMetadata(paths, metadata);
  let target: DockerTarget | undefined;
  let watchdog: ChildProcess | undefined;
  let vm: Awaited<ReturnType<typeof startServerVm>> | undefined;
  let broker: ServerHttpBroker | undefined;
  let createAttempted = false;
  const stop = () => {
    stopping ??= (async () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (socket?.listening) socket.close();
      socket?.closeAllConnections();
      const id = await creating.catch(() => undefined);
      await vm?.stop();
      if (id && target) {
        const removed = await execa(getAwfDockerBinary(), dockerArgs(target, ['rm', '-fv', id], dockerConfig), {
          env: dockerEnv(target), reject: false, timeout: 30_000,
        });
        if (removed.exitCode !== 0 && !isMissingContainer(`${removed.stderr}\n${removed.stdout}`)) {
          throw new Error('Failed to remove server enclave container');
        }
        rmSync(metadataPath(paths), { force: true });
        stopExpiryWatchdog(watchdog);
      } else if (!createAttempted) {
        rmSync(metadataPath(paths), { force: true });
        stopExpiryWatchdog(watchdog);
      }
    })();
    void stopping.finally(() => active.delete(config.workDir)).catch(() => undefined);
    return stopping;
  };
  const checkActive = () => {
    if (stopping || Date.now() >= expiresAt) throw new Error('Server enclave TTL expired during startup');
    if (watchdog) assertExpiryWatchdogRunning(watchdog);
  };
  const arm = async (tools?: CloudHypervisorNonDockerHostToolPaths) => {
    // Both this facade and the single-file CLI export the cleanup registry.
    watchdog = await startExpiryWatchdog(runId, expiresAt, target!, __filename, tools);
    watchdog.once('exit', () => {
      if (Date.now() < expiresAt && !stopping) {
        void stop().catch(() => logger.error('Server enclave watchdog failure cleanup failed'));
      }
    });
    checkActive();
  };
  const prepare = async () => {
    await sweepExpiredServerContainers(target!, expiresAt);
    checkActive();
    await prepareImage(server, target!, expiresAt);
    checkActive();
  };
  const creating = (async () => {
    target = await resolveDockerTarget(expiresAt);
    checkActive();
    if (server.runtime === 'cloud-hypervisor') {
      vm = await startServerVm(config, runId, arm, async destination => {
        checkActive();
        await prepare();
        await stageServerImage(server, destination, async (args, output?: Writable) => {
          if (args[0] === 'create') {
            checkActive();
            createAttempted = true;
          }
          if (args[0] === 'export') {
            if (!output) throw new Error('Missing server image export stream');
            return exportServerImageToStream(
              getAwfDockerBinary(), dockerArgs(target!, args, dockerConfig),
              dockerEnv(target!), output, remainingTimeout(expiresAt, 120_000),
            );
          }
          const { stdout } = await execa(getAwfDockerBinary(), dockerArgs(target!, args, dockerConfig), {
            env: dockerEnv(target!),
            timeout: args[0] === 'rm' || args[0] === 'ps' ? 5_000 : remainingTimeout(expiresAt, 120_000),
          });
          if (args[0] === 'rm') createAttempted = false;
          return stdout;
        }, expiresAt, ['--label', `awf.enclave.run=${runId}`, '--label', `${serverLabel}=true`,
          '--label', `${expiryLabel}=${expiresAt}`]);
        checkActive();
      }, checkActive);
      return undefined;
    }
    await arm();
    await prepare();
    createAttempted = true;
    const id = await createContainer(server, runId, expiresAt, dockerConfig, target, expiresAt);
    metadata.containerId = id;
    writeMetadata(paths, metadata);
    return id;
  })();
  active.set(config.workDir, {
    stop,
    ready: async candidate => {
      checkActive();
      if (candidate.enclaves?.server !== server || socket?.listening !== true || !broker) return false;
      const healthy = await broker.healthy();
      checkActive();
      return healthy && socket?.listening === true;
    },
  });
  timer = setTimeout(() => {
    void stop().catch(() => logger.error('Server enclave TTL cleanup failed'));
  }, Math.max(0, expiresAt - Date.now()));
  try {
    const id = await creating;
    if (stopping || Date.now() >= expiresAt) {
      await stop();
      throw new Error('Server enclave TTL expired during startup');
    }
    let transport: (ms: number) => ServerHttpConnectResult;
    if (id) {
      await execa(getAwfDockerBinary(), dockerArgs(target!, ['start', id], dockerConfig), {
        env: dockerEnv(target!), timeout: remainingTimeout(expiresAt, 30_000),
      });
      transport = ms => connect(id, server.port, ms, target!);
    } else if (vm) {
      transport = vm.connect;
    } else {
      throw new Error('Server enclave transport is missing');
    }
    checkActive();
    broker = new ServerHttpBroker(server, transport);
    const deadline = Math.min(Date.now() + server.readinessTimeout * 1000, expiresAt);
    while (!stopping && !(await broker.healthy())) {
      if (Date.now() >= deadline) {
        throw new Error(Date.now() >= expiresAt
          ? 'Server enclave TTL expired during startup'
          : 'Server enclave readiness timed out');
      }
      await sleep(Math.min(250, deadline - Date.now()));
    }
    if (stopping || Date.now() >= expiresAt) throw new Error('Server enclave expired during startup');
    socket = listener(broker);
    socket.listen(join(paths.hostExecutorDir, 'http.sock'));
    await once(socket, 'listening');
    if (stopping || Date.now() >= expiresAt) {
      await stop();
      throw new Error('Server enclave expired during startup');
    }
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      logger.error('Server enclave startup cleanup failed', cleanupError);
    }
    throw error;
  }
}

export async function assertServerEnclaveReady(config: WrapperConfig): Promise<void> {
  if (!(await active.get(config.workDir)?.ready(config))) throw new Error('Server enclave is not ready');
}

export async function stopServerEnclave(config: WrapperConfig): Promise<void> {
  await active.get(config.workDir)?.stop();
}
