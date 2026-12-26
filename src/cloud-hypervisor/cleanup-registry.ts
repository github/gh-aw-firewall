import * as path from 'path';
import type { MicrovmNetworkPlan } from '../microvm/network';
import type { CloudHypervisorRunPaths } from './manager-types';
import type { CloudHypervisorVmmIdentityToolPaths } from './vmm-identity';
import type { CloudHypervisorEmptyNetworkNamespacePlan } from './network-namespace';
import { createCleanupHandle } from './cleanup-handle';
import {
  assertSafeRecordPaths,
  CLEANUP_RECORD_VERSION,
  type CleanupRecord,
  type FileIdentity,
} from './cleanup-identity';
import {
  captureFileIdentity,
  captureInterfaceIdentity,
  captureProcessIdentity,
  processMatches,
  readMounts,
  stopProcess,
} from './cleanup-process';
import {
  formatError,
  pathExists,
  resolveCleanupDependencies,
  type CleanupRegistryDependencies,
  type ResolvedCleanupDependencies,
} from './cleanup-dependencies';
import { deleteNetwork, validateRecordResources } from './cleanup-network';
import { deleteVmmIdentity } from './cleanup-vmm-identity';
import {
  assertNoMountsUnder,
  claimRecord,
  ensureRegistryDirectory,
  readRecord,
  removeExactDirectory,
  unmountVirtiofsdResources,
  writeRecord,
} from './cleanup-record-store';
import type { CloudHypervisorDevicePath } from './device-acl';

export type { CleanupRegistryDependencies } from './cleanup-dependencies';

export type CloudHypervisorNetworkResource =
  'netns' | 'hostVeth' | 'namespaceVeth' | 'tap';

export interface CloudHypervisorCleanupHandle {
  captureNetworkPlan(plan: MicrovmNetworkPlan): Promise<void>;
  captureEmptyNetworkNamespace(plan: CloudHypervisorEmptyNetworkNamespacePlan): Promise<void>;
  captureArtifactSnapshot(directory: string): Promise<void>;
  prepareVmmAccount(name: string): Promise<void>;
  captureVmmIdentity(identity: import('./vmm-identity').CloudHypervisorVmmIdentity): Promise<void>;
  prepareVmmAcl(
    path: CloudHypervisorDevicePath,
    baseline: readonly string[],
    temporaryUids?: readonly number[],
  ): Promise<void>;
  releaseVmmAcl(path: string): Promise<void>;
  captureNetworkResource(resource: CloudHypervisorNetworkResource): Promise<void>;
  captureRunDirectory(): Promise<void>;
  captureCgroup(): Promise<void>;
  captureVirtiofsdResources(): Promise<void>;
  prepareProcess(
    key: string,
    executable: string,
    socketPath: string,
    sourcePath?: string,
  ): Promise<void>;
  captureProcess(key: string, pid: number): Promise<void>;
  complete(): Promise<void>;
}

export interface CloudHypervisorCleanupRegistry {
  hasPendingRecord(runId: string): Promise<boolean>;
  reapPending(
    ipPath: string,
    umountPath: string,
    vmmTools?: CloudHypervisorVmmIdentityToolPaths,
  ): Promise<void>;
  reapExpiredServerRun?(
    runId: string,
    expiresAt: number,
    ipPath: string,
    umountPath: string,
    vmmTools?: CloudHypervisorVmmIdentityToolPaths,
  ): Promise<boolean>;
  reapExpiredBrowserRun?(
    runId: string,
    expiresAt: number,
    ipPath: string,
    umountPath: string,
    vmmTools?: CloudHypervisorVmmIdentityToolPaths,
  ): Promise<boolean>;
  createPending(
    paths: CloudHypervisorRunPaths,
    cloudHypervisorBinary: string,
    ipPath: string,
  ): Promise<CloudHypervisorCleanupHandle>;
  create(
    paths: CloudHypervisorRunPaths,
    plan: MicrovmNetworkPlan,
    cloudHypervisorBinary: string,
    ipPath: string,
  ): Promise<CloudHypervisorCleanupHandle>;
}

/**
 * Orchestration facade over the focused cleanup modules: record persistence
 * (`cleanup-record-store`), network teardown (`cleanup-network`), VMM identity
 * teardown (`cleanup-vmm-identity`) and process teardown (`cleanup-process`).
 */
export class DurableCloudHypervisorCleanupRegistry implements CloudHypervisorCleanupRegistry {
  private readonly dependencies: ResolvedCleanupDependencies;

  constructor(dependencies: CleanupRegistryDependencies = {}) {
    this.dependencies = resolveCleanupDependencies(dependencies);
  }

  async hasPendingRecord(runId: string): Promise<boolean> {
    if (!/^[A-Za-z0-9_.-]+$/.test(runId)) throw new Error('Invalid Cloud Hypervisor run ID');
    try {
      await this.dependencies.lstat(path.join(this.dependencies.rootDirectory, `${runId}.json`));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async reapPending(
    ipPath: string,
    umountPath: string,
    vmmTools?: CloudHypervisorVmmIdentityToolPaths,
  ): Promise<void> {
    await ensureRegistryDirectory(this.dependencies);
    const names = await this.dependencies.readdir(this.dependencies.rootDirectory);
    const errors: string[] = [];
    for (const name of names) {
      if (!/^[A-Za-z0-9_.-]+\.json$/.test(name)) continue;
      const recordPath = path.join(this.dependencies.rootDirectory, name);
      try {
        if (!await this.readAbandonedRecord(recordPath)) continue;
        const release = await claimRecord(this.dependencies, recordPath);
        if (!release) continue;
        try {
          // Another reaper may have finished, or the run ID may have been reused.
          const record = await this.readAbandonedRecord(recordPath);
          if (!record) continue;
          await this.reapRecord(recordPath, record, ipPath, umountPath, vmmTools);
        } finally {
          await release();
        }
      } catch (error) {
        errors.push(`${recordPath}: ${formatError(error)}`);
      }
    }
    if (errors.length > 0) {
      throw new Error(
        `Cloud Hypervisor stale cleanup is incomplete; retained recovery records: ${errors.join('; ')}`,
      );
    }
  }

  private async readAbandonedRecord(recordPath: string): Promise<CleanupRecord | undefined> {
    const record = await readRecord(this.dependencies, recordPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!record || await processMatches(this.dependencies, record.owner)) return undefined;
    return record;
  }

  async reapExpiredServerRun(
    runId: string,
    expiresAt: number,
    ipPath: string,
    umountPath: string,
    vmmTools?: CloudHypervisorVmmIdentityToolPaths,
  ): Promise<boolean> {
    return this.reapExpiredEnclaveRun('server-enclave', 'server', runId, expiresAt, ipPath, umountPath, vmmTools);
  }

  async reapExpiredBrowserRun(
    runId: string,
    expiresAt: number,
    ipPath: string,
    umountPath: string,
    vmmTools?: CloudHypervisorVmmIdentityToolPaths,
  ): Promise<boolean> {
    return this.reapExpiredEnclaveRun('browser-enclave', 'browser', runId, expiresAt, ipPath, umountPath, vmmTools);
  }

  private async reapExpiredEnclaveRun(
    kind: 'server-enclave' | 'browser-enclave',
    ownerId: 'server' | 'browser',
    runId: string,
    expiresAt: number,
    ipPath: string,
    umountPath: string,
    vmmTools?: CloudHypervisorVmmIdentityToolPaths,
  ): Promise<boolean> {
    if (!/^[A-Za-z0-9_.-]+$/.test(runId)) throw new Error('Invalid Cloud Hypervisor run ID');
    if (!Number.isSafeInteger(expiresAt) || Date.now() < expiresAt) {
      throw new Error(`Cloud Hypervisor ${ownerId} run has not expired`);
    }
    const recordPath = path.join(this.dependencies.rootDirectory, `${runId}.json`);
    if (!(await pathExists(recordPath, this.dependencies.lstat))) return false;
    const record = await readRecord(this.dependencies, recordPath);
    if (record.runId !== runId || record.workload?.kind !== kind
      || record.workload.ownerId !== ownerId || record.workload.invocationId !== runId) {
      throw new Error(`Cloud Hypervisor ${ownerId} cleanup identity mismatch`);
    }
    const release = await claimRecord(this.dependencies, recordPath);
    if (!release) return true;
    try {
      await this.reapRecord(recordPath, record, ipPath, umountPath, vmmTools);
      return true;
    } finally {
      await release();
    }
  }

  async create(
    paths: CloudHypervisorRunPaths,
    plan: MicrovmNetworkPlan,
    cloudHypervisorBinary: string,
    ipPath: string,
  ): Promise<CloudHypervisorCleanupHandle> {
    return this.createRecord(paths, plan, cloudHypervisorBinary, ipPath);
  }

  async createPending(
    paths: CloudHypervisorRunPaths,
    cloudHypervisorBinary: string,
    ipPath: string,
  ): Promise<CloudHypervisorCleanupHandle> {
    return this.createRecord(paths, undefined, cloudHypervisorBinary, ipPath);
  }

  private async createRecord(
    paths: CloudHypervisorRunPaths,
    plan: MicrovmNetworkPlan | undefined,
    cloudHypervisorBinary: string,
    ipPath: string,
  ): Promise<CloudHypervisorCleanupHandle> {
    await ensureRegistryDirectory(this.dependencies);
    assertSafeRecordPaths(paths, plan);
    const recordPath = path.join(this.dependencies.rootDirectory, `${paths.runId}.json`);
    const owner = await captureProcessIdentity(this.dependencies, this.dependencies.processId);
    const binary = await this.dependencies.realpath(cloudHypervisorBinary);
    const record: CleanupRecord = {
      version: CLEANUP_RECORD_VERSION,
      runId: paths.runId,
      workload: paths.workloadIdentity ?? {
        kind: 'primary-agent',
        ownerId: 'primary-agent',
      },
      owner,
      cloudHypervisorBinary: binary,
      paths: {
        runDirectory: paths.runDirectory,
        cgroupPath: paths.cgroupPath,
        virtiofsdShareDirectory: paths.virtiofsdShareDirectory,
      },
      ...(plan ? { network: {
        mode: plan.mode ?? 'primary',
        namespaceName: plan.namespaceName,
        netnsPath: plan.netnsPath,
        hostVethName: plan.hostVethName,
        namespaceVethName: plan.namespaceVethName,
        tapName: plan.tapName,
        infrastructureBridge: plan.infrastructureBridge,
        hostForwardRuleComment: plan.hostForwardRuleComment,
      } } : {}),
      identities: {},
      processes: {},
      mounts: [],
      updatedAt: new Date().toISOString(),
    };
    if (paths.runBaseDir.startsWith('/run/awf-cloud-hypervisor/enclave-storage/')) {
      const directory = `/run/awf-cloud-hypervisor/enclave-storage/${paths.runId}`;
      const mount = (await readMounts(this.dependencies.readFile)).find((mount) => mount.mountPoint === directory);
      if (!mount) throw new Error('Invocation storage mount identity is unavailable');
      record.invocationStorage = {
        bootId: (await this.dependencies.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim(),
        directory, mount,
        identity: await captureFileIdentity(this.dependencies.lstat, directory),
        parentIdentity: await captureFileIdentity(this.dependencies.lstat, path.dirname(directory)),
      };
    }
    await writeRecord(this.dependencies, recordPath, record, true);
    return createCleanupHandle({
      recordPath,
      record,
      ipPath,
      persist: () => writeRecord(this.dependencies, recordPath, record, false),
      unlink: this.dependencies.unlink,
      realpath: this.dependencies.realpath,
      sleep: this.dependencies.sleep,
      pathExists: (filePath) => pathExists(filePath, this.dependencies.lstat),
      captureFileIdentity: (filePath) => captureFileIdentity(this.dependencies.lstat, filePath),
      captureInterfaceIdentity: (commandPath, name, namespace) =>
        captureInterfaceIdentity(this.dependencies.run, commandPath, name, namespace),
      captureProcessIdentity: (pid) => captureProcessIdentity(this.dependencies, pid),
      readMounts: () => readMounts(this.dependencies.readFile),
    });
  }

  private async reapRecord(
    recordPath: string,
    record: CleanupRecord,
    ipPath: string,
    umountPath: string,
    vmmTools?: CloudHypervisorVmmIdentityToolPaths,
  ): Promise<void> {
    await validateRecordResources(this.dependencies, record, ipPath);
    for (const [key, recorded] of Object.entries(record.processes)) {
      if (recorded.state === 'pending' || !recorded.identity) {
        throw new Error(`process "${key}" launch identity was never committed`);
      }
      if (await processMatches(this.dependencies, recorded.identity, recorded)) {
        await stopProcess(this.dependencies, recorded.identity, recorded);
      }
    }
    await unmountVirtiofsdResources(this.dependencies, record, umountPath);
    if (record.network) await deleteNetwork(this.dependencies, record, ipPath);
    await removeExactDirectory(
      record.paths.cgroupPath, record.identities.cgroup, this.dependencies, false,
    );
    await this.removeDirectoryTree(record.paths.runDirectory, record.identities.runDirectory);
    await this.removeDirectoryTree(
      record.paths.virtiofsdShareDirectory,
      record.identities.virtiofsdShareDirectory,
    );
    if (record.paths.artifactSnapshotDirectory && !record.invocationStorage) {
      await this.removeDirectoryTree(
        record.paths.artifactSnapshotDirectory,
        record.identities.artifactSnapshotDirectory,
      );
    }
    await deleteVmmIdentity(
      this.dependencies,
      record,
      vmmTools,
      () => writeRecord(this.dependencies, recordPath, record, false),
    );
    await this.dependencies.unlink(recordPath);
  }

  private async removeDirectoryTree(
    directory: string,
    expected: FileIdentity | undefined,
  ): Promise<void> {
    await assertNoMountsUnder(this.dependencies, directory);
    await removeExactDirectory(directory, expected, this.dependencies, true);
  }
}
