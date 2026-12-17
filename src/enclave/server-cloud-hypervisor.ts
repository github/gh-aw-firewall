import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { join } from 'path';
import execa from 'execa';
import {
  CloudHypervisorManager,
  createCloudHypervisorRunPaths,
  resolveCloudHypervisorManagerDependencies,
} from '../cloud-hypervisor/manager';
import {
  runCloudHypervisorPreflight,
  type CloudHypervisorNonDockerHostToolPaths,
} from '../cloud-hypervisor/preflight';
import type { CloudHypervisorRunPaths } from '../cloud-hypervisor/manager';
import type { CloudHypervisorCleanupHandle } from '../cloud-hypervisor/cleanup-registry';
import { logger } from '../logger';
import type { WrapperConfig } from '../types';
import { browserResources, serverResources } from './server-oci';
import { connectServerVsock } from './server-vsock';

async function shutdownServerVsock(socketPath: string): Promise<void> {
  const { stream, settled } = connectServerVsock(socketPath, 1000, 5002);
  const timer = setTimeout(() => stream.destroy(new Error('Server guest shutdown timed out')), 5000);
  stream.end('SHUTDOWN\n');
  try {
    await settled;
  } finally {
    clearTimeout(timer);
  }
}

export interface BrowserVmBeforeBootContext {
  vsockSocketPath: string;
  vmmIdentity: { uid: number; gid: number };
}

interface StartEnclaveVmOptions {
  kind: 'server-enclave' | 'browser-enclave';
  ownerId: 'server' | 'browser';
  cmdlineMarker: 'awf.server=1' | 'awf.browser=1';
  resources: { memoryMib: number; vcpuCount: number; cpuQuotaMilli: number };
  runId: string;
  arm?: (tools: CloudHypervisorNonDockerHostToolPaths) => Promise<void>;
  stageDisk: (destination: string) => Promise<void>;
  checkActive: () => void;
  beforeBoot?: (context: BrowserVmBeforeBootContext) => Promise<void>;
}

async function startIsolatedEnclaveVm(config: WrapperConfig, options: StartEnclaveVmOptions) {
  const runtime = config.cloudHypervisor;
  if (!runtime?.previewEnabled || !runtime.rootfsPath) {
    throw new Error(
      `Cloud Hypervisor ${options.ownerId} requires preview opt-in and pinned kernel, rootfs and supervisor artifacts`,
    );
  }
  const { memoryMib, vcpuCount, cpuQuotaMilli } = options.resources;
  const dependencies = resolveCloudHypervisorManagerDependencies({ stageServerDisk: options.stageDisk });
  const workloadIdentity = options.kind === 'server-enclave'
    ? { kind: 'server-enclave' as const, ownerId: 'server' as const, invocationId: options.runId }
    : { kind: 'browser-enclave' as const, ownerId: 'browser' as const, invocationId: options.runId };
  let artifacts: Awaited<ReturnType<typeof runCloudHypervisorPreflight>> | undefined;
  let paths: CloudHypervisorRunPaths | undefined;
  let cleanupRecord: CloudHypervisorCleanupHandle | undefined;
  let manager: CloudHypervisorManager | undefined;
  const stop = async () => {
    if (manager?.paths.vsockSocketPath) {
      try {
        await shutdownServerVsock(manager.paths.vsockSocketPath);
      } catch {
        // The VMM shutdown below is the bounded fallback.
      }
    }
    await manager?.stop();
    if (artifacts) {
      await fs.rm(artifacts.artifactSnapshotDirectory, { recursive: true, force: true });
    }
    if (manager) await manager.completeCleanupRecord();
    else await cleanupRecord?.complete();
  };
  try {
    const launch = dependencies.launch;
    dependencies.launch = (...args) => {
      options.checkActive();
      return launch(...args);
    };
    const verifiedArtifacts = await runCloudHypervisorPreflight(runtime, {
      onArtifactSnapshotDirectoryCreated: async (directory, cloudHypervisorBinary, tools) => {
        paths = (dependencies.createRunPaths ?? createCloudHypervisorRunPaths)(
          join(directory, 'cloud-hypervisor'), options.runId, workloadIdentity,
        );
        dependencies.createRunPaths = () => paths!;
        cleanupRecord = await dependencies.cleanupRegistry.createPending(
          paths, cloudHypervisorBinary, tools.ip,
        );
        await cleanupRecord.captureArtifactSnapshot(directory);
        if (options.arm) await options.arm(tools);
      },
    });
    artifacts = verifiedArtifacts;
    if (!paths || !cleanupRecord) throw new Error('Cloud Hypervisor artifact cleanup was not registered');
    const profile = workloadIdentity.kind === 'server-enclave'
      ? {
          kind: 'server-enclave' as const,
          identity: workloadIdentity,
          artifact: 'primary' as const,
          network: { mode: 'none' as const },
          rawOutput: 'discard' as const,
          cpuQuotaMilli,
        }
      : {
          kind: 'browser-enclave' as const,
          identity: workloadIdentity,
          artifact: 'primary' as const,
          network: { mode: 'none' as const },
          rawOutput: 'discard' as const,
          cpuQuotaMilli,
        };
    manager = new CloudHypervisorManager({
      ...runtime, memoryMib, vcpuCount, cloudHypervisorBinary: verifiedArtifacts.cloudHypervisorBinary,
    }, config.workDir, dependencies, options.runId, profile, undefined, verifiedArtifacts, true);
    manager.adoptPreRegisteredCleanupRecord(cleanupRecord);
    // Isolated enclaves boot the immutable guest directly, without the primary
    // agent's rootfs preparation step. Verify its embedded init before boot.
    const { stdout } = await execa(verifiedArtifacts.tools.debugfs, [
      '-R', 'cat /usr/sbin/awf-supervisor', verifiedArtifacts.rootfsPath,
    ], { encoding: 'buffer', stripFinalNewline: false, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
    if (createHash('sha256').update(stdout).digest('hex') !== verifiedArtifacts.artifactDigests.supervisor
      || !stdout.includes(options.cmdlineMarker)) {
      throw new Error(`Cloud Hypervisor rootfs requires the pinned ${options.ownerId}-capable awf-supervisor`);
    }
    options.checkActive();
    await manager.start();
    if (options.beforeBoot) {
      const identity = manager.vmmIdentity;
      if (!identity) throw new Error(`Cloud Hypervisor ${options.ownerId} VMM identity is missing`);
      await options.beforeBoot({
        vsockSocketPath: manager.paths.vsockSocketPath,
        vmmIdentity: { uid: identity.uid, gid: identity.gid },
      });
    }
    options.checkActive();
    await manager.startInstance();
    const socket = manager.paths.vsockSocketPath;
    return { stop, vsockSocketPath: socket, connect: (ms: number) => connectServerVsock(socket, ms) };
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      logger.error(`${options.ownerId === 'browser' ? 'Browser' : 'Server'} VM startup cleanup failed`, cleanupError);
    }
    throw error;
  }
}

export async function startServerVm(
  config: WrapperConfig,
  runId: string,
  arm: (tools: CloudHypervisorNonDockerHostToolPaths) => Promise<void>,
  stageServerDisk: (destination: string) => Promise<void>,
  checkActive: () => void,
) {
  const server = config.enclaves?.server;
  if (server?.runtime !== 'cloud-hypervisor') {
    throw new Error('Cloud Hypervisor server requires preview opt-in and pinned kernel, rootfs and supervisor artifacts');
  }
  const { stop, connect } = await startIsolatedEnclaveVm(config, {
    kind: 'server-enclave',
    ownerId: 'server',
    cmdlineMarker: 'awf.server=1',
    resources: serverResources(server),
    runId,
    arm,
    stageDisk: stageServerDisk,
    checkActive,
  });
  return { stop, connect };
}

export async function startBrowserVm(
  config: WrapperConfig,
  browserRunId: string,
  stageBrowserDisk: (destination: string) => Promise<void>,
  checkActive: () => void,
  beforeBoot?: (context: BrowserVmBeforeBootContext) => Promise<void>,
) {
  const browser = config.enclaves?.server?.browser;
  if (browser?.runtime !== 'cloud-hypervisor') {
    throw new Error('Cloud Hypervisor browser requires preview opt-in and pinned kernel, rootfs and supervisor artifacts');
  }
  return startIsolatedEnclaveVm(config, {
    kind: 'browser-enclave',
    ownerId: 'browser',
    cmdlineMarker: 'awf.browser=1',
    resources: browserResources(browser),
    runId: browserRunId,
    stageDisk: stageBrowserDisk,
    checkActive,
    beforeBoot,
  });
}
