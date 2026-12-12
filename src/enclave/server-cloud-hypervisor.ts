import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import execa from 'execa';
import { CloudHypervisorManager, resolveCloudHypervisorManagerDependencies } from '../cloud-hypervisor/manager';
import { runCloudHypervisorPreflight, type CloudHypervisorHostToolPaths } from '../cloud-hypervisor/preflight';
import type { WrapperConfig } from '../types';
import { serverResources } from './server-oci';
import { connectServerVsock } from './server-vsock';

export async function startServerVm(
  config: WrapperConfig,
  runId: string,
  arm: (tools: CloudHypervisorHostToolPaths) => Promise<void>,
  stageServerDisk: (destination: string) => Promise<void>,
  checkActive: () => void,
) {
  const runtime = config.cloudHypervisor;
  const server = config.enclaves?.server;
  if (!runtime?.previewEnabled || !runtime.rootfsPath || server?.runtime !== 'cloud-hypervisor') {
    throw new Error('Cloud Hypervisor server requires preview opt-in and pinned kernel, rootfs and supervisor artifacts');
  }
  const { memoryMib, vcpuCount, cpuQuotaMilli } = serverResources(server);
  const artifacts = await runCloudHypervisorPreflight(runtime);
  let manager: CloudHypervisorManager | undefined;
  const stop = async () => {
    await manager?.stop();
    await fs.rm(artifacts.artifactSnapshotDirectory, { recursive: true, force: true });
    await manager?.completeCleanupRecord();
  };
  try {
    // The server boots the immutable guest directly, without the primary
    // agent's rootfs preparation step. Verify its embedded init before boot.
    const { stdout } = await execa(artifacts.tools.debugfs, [
      '-R', 'cat /usr/sbin/awf-supervisor', artifacts.rootfsPath,
    ], { encoding: 'buffer', stripFinalNewline: false, timeout: 10_000, maxBuffer: 32 * 1024 * 1024 });
    if (createHash('sha256').update(stdout).digest('hex') !== artifacts.artifactDigests.supervisor
      || !stdout.includes('awf.server=1')) {
      throw new Error('Cloud Hypervisor rootfs requires the pinned server-capable awf-supervisor');
    }
    checkActive();
    await arm(artifacts.tools);
    const dependencies = resolveCloudHypervisorManagerDependencies({ stageServerDisk });
    const launch = dependencies.launch;
    dependencies.launch = (...args) => {
      checkActive();
      return launch(...args);
    };
    manager = new CloudHypervisorManager({
      ...runtime, memoryMib, vcpuCount, cloudHypervisorBinary: artifacts.cloudHypervisorBinary,
    }, config.workDir, dependencies, undefined, {
      kind: 'server-enclave',
      identity: { kind: 'server-enclave', ownerId: 'server', invocationId: runId },
      artifact: 'primary', network: { mode: 'none' }, rawOutput: 'discard', cpuQuotaMilli,
    }, undefined, artifacts, true);
    await manager.start();
    checkActive();
    await manager.startInstance();
    const socket = manager.paths.vsockSocketPath;
    return { stop, connect: (ms: number) => connectServerVsock(socket, ms) };
  } catch (error) {
    await stop();
    throw error;
  }
}
