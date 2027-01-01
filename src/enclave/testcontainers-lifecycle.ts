import * as fs from 'fs';
import * as path from 'path';
import execa from 'execa';
import { getAwfDockerBinary } from '../docker-host';
import { getSafeHostGid, getSafeHostUid } from '../host-identity';
import { logger } from '../logger';
import type { WrapperConfig } from '../types';
import { readEnclaveRunId, type EnclavePaths } from './paths';
import { dockerArgs, dockerEnv, resolveDockerTarget, type DockerTarget } from './server-docker-target';
import {
  ContainerTestcontainersPortProxy,
  type TestcontainersPortProxyLike,
} from './testcontainers-port-proxy';
import { TESTCONTAINERS_ENCLAVE_LABEL, TESTCONTAINERS_RUN_LABEL, TestcontainersBroker } from './testcontainers-broker';

export const AGENT_TESTCONTAINERS_SOCKET_PATH = '/run/awf-docker/docker.sock';
const DEFAULT_IMAGE_REGISTRY = 'ghcr.io/github/gh-aw-firewall';
const DEFAULT_IMAGE_TAG = 'latest';

export interface ActiveTestcontainersRun {
  runId: string;
  networkName: string;
  gatewayIp: string;
  socketPath: string;
  ryuk: 'scoped-broker' | 'disabled';
}

interface TestcontainersRunState extends ActiveTestcontainersRun {
  target: DockerTarget;
  broker: TestcontainersBroker;
  portProxy: TestcontainersPortProxyLike;
  timer?: NodeJS.Timeout;
  stopping?: Promise<void>;
}

const activeRuns = new Map<string, TestcontainersRunState>();

export function getActiveTestcontainersRun(workDir: string): ActiveTestcontainersRun | undefined {
  const state = activeRuns.get(workDir);
  if (!state) return undefined;
  return {
    runId: state.runId,
    networkName: state.networkName,
    gatewayIp: state.gatewayIp,
    socketPath: state.socketPath,
    ryuk: state.ryuk,
  };
}

async function createInternalNetwork(
  target: DockerTarget,
  networkName: string,
  runId: string,
): Promise<string> {
  const env = dockerEnv(target);
  await execa(getAwfDockerBinary(), dockerArgs(target, [
    'network', 'create',
    '--driver', 'bridge',
    '--internal',
    '--label', `${TESTCONTAINERS_RUN_LABEL}=${runId}`,
    '--label', `${TESTCONTAINERS_ENCLAVE_LABEL}=testcontainers`,
    networkName,
  ]), { env, timeout: 30_000 });

  try {
    const inspected = await execa(getAwfDockerBinary(), dockerArgs(target, [
      'network', 'inspect', networkName,
      '--format', '{{(index .IPAM.Config 0).Gateway}}',
    ]), { env, timeout: 15_000 });

    const gatewayIp = inspected.stdout.trim();
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(gatewayIp)) {
      throw new Error(`Failed to resolve IPv4 gateway for internal network "${networkName}": "${gatewayIp}"`);
    }
    return gatewayIp;
  } catch (err) {
    await cleanupFailedStart(target, runId, networkName);
    throw err;
  }
}

async function cleanupRunResources(target: DockerTarget, runId: string, networkName: string): Promise<void> {
  const env = dockerEnv(target);
  const bin = getAwfDockerBinary();
  const filter = `label=${TESTCONTAINERS_RUN_LABEL}=${runId}`;

  const containers = await execa(bin, dockerArgs(target, ['ps', '-aq', '--filter', filter]), {
    env, reject: false, timeout: 30_000,
  });
  const containerIds = containers.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (containerIds.length > 0) {
    await execa(bin, dockerArgs(target, ['rm', '-f', ...containerIds]), {
      env, reject: false, timeout: 60_000,
    });
  }

  const volumes = await execa(bin, dockerArgs(target, ['volume', 'ls', '-q', '--filter', filter]), {
    env, reject: false, timeout: 30_000,
  });
  const volumeNames = volumes.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (volumeNames.length > 0) {
    await execa(bin, dockerArgs(target, ['volume', 'rm', '-f', ...volumeNames]), {
      env, reject: false, timeout: 30_000,
    });
  }

  const networks = await execa(bin, dockerArgs(target, ['network', 'ls', '-q', '--filter', filter]), {
    env, reject: false, timeout: 30_000,
  });
  const networkIds = new Set(networks.stdout.split('\n').map((s) => s.trim()).filter(Boolean));
  networkIds.add(networkName);
  for (const id of networkIds) {
    await execa(bin, dockerArgs(target, ['network', 'rm', id]), {
      env, reject: false, timeout: 30_000,
    });
  }
}

async function cleanupFailedStart(target: DockerTarget, runId: string, networkName: string): Promise<void> {
  try {
    await cleanupRunResources(target, runId, networkName);
  } catch (err) {
    logger.warn('Testcontainers resource cleanup failed', err);
  }
}

export async function startTestcontainersEnclave(
  config: WrapperConfig,
  paths: EnclavePaths,
): Promise<void> {
  const tc = config.enclaves?.testcontainers;
  const runId = readEnclaveRunId(paths);
  if (!tc?.enabled || !runId || activeRuns.has(config.workDir)) {
    throw new Error('Invalid testcontainers enclave run');
  }

  const deadline = Date.now() + tc.timeout * 1000;
  const target = await resolveDockerTarget(deadline);
  const networkName = `awf-tc-${runId.slice(0, 12)}`;
  await createInternalNetwork(target, networkName, runId);

  const socketPath = path.join(paths.hostExecutorDir, 'testcontainers-docker.sock');
  const receiptsPath = path.join(paths.auditDir, 'enclave-host-executor.jsonl');
  const registry = config.imageRegistry || DEFAULT_IMAGE_REGISTRY;
  const tag = config.imageTag || DEFAULT_IMAGE_TAG;
  const proxyImage = `${registry}/api-proxy:${tag}`;
  const portProxy = new ContainerTestcontainersPortProxy({
    target,
    runId,
    networkName,
    controlDir: path.join(paths.hostExecutorDir, 'port-proxy'),
    proxyImage,
    maxPorts: tc.maxPorts,
  });
  let gatewayIp: string;
  try {
    gatewayIp = await portProxy.start();
  } catch (err) {
    await cleanupFailedStart(target, runId, networkName);
    throw err;
  }
  const workspaceDir = config.containerWorkDir || process.cwd();

  const broker = new TestcontainersBroker({
    runId,
    config: tc,
    upstreamEndpoint: target.endpoint,
    socketPath,
    networkName,
    workspaceDir,
    defaultAllowedRegistries: config.allowedDomains ?? [],
    portProxy,
    receiptsPath,
  });

  let brokerStarted = false;
  try {
    await broker.start();
    brokerStarted = true;
    fs.chmodSync(socketPath, 0o660);
    if (process.getuid?.() === 0) {
      const uid = Number.parseInt(getSafeHostUid(), 10);
      const gid = Number.parseInt(getSafeHostGid(), 10);
      fs.chownSync(socketPath, uid, gid);
    }
  } catch (err) {
    if (brokerStarted) {
      try {
        await broker.stop();
      } catch (stopErr) {
        logger.warn('Testcontainers broker stop failed', stopErr);
      }
    }
    try {
      await portProxy.close();
    } catch (closeErr) {
      logger.warn('Testcontainers port proxy close failed', closeErr);
    }
    await cleanupFailedStart(target, runId, networkName);
    throw err;
  }

  const state: TestcontainersRunState = {
    runId,
    networkName,
    gatewayIp,
    socketPath,
    ryuk: tc.ryuk,
    target,
    broker,
    portProxy,
  };
  state.timer = setTimeout(() => {
    void stopTestcontainersEnclave(config).catch((err) => {
      logger.error('Testcontainers enclave TTL cleanup failed', err);
    });
  }, Math.max(0, deadline - Date.now()));
  state.timer.unref?.();

  activeRuns.set(config.workDir, state);
  logger.info(
    `Testcontainers enclave ready: network=${networkName}, proxy=${gatewayIp}, socket=${socketPath}`,
  );
}

export async function stopTestcontainersEnclave(config: WrapperConfig): Promise<void> {
  const state = activeRuns.get(config.workDir);
  if (!state) return;
  if (state.stopping) {
    await state.stopping;
    return;
  }
  state.stopping = (async () => {
    if (state.timer) clearTimeout(state.timer);
    try {
      await state.broker.stop();
    } catch (err) {
      logger.warn('Testcontainers broker stop failed', err);
    }
    try {
      await state.portProxy.close();
    } catch (err) {
      logger.warn('Testcontainers port proxy close failed', err);
    }
    try {
      await cleanupRunResources(state.target, state.runId, state.networkName);
    } catch (err) {
      logger.warn('Testcontainers resource cleanup failed', err);
    }
    activeRuns.delete(config.workDir);
  })();
  await state.stopping;
}
