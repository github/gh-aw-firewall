import { randomBytes } from 'crypto';
import { promises as fs } from 'fs';
import * as path from 'path';
import type { ExecaChildProcess } from 'execa';
import {
  assertSafeMicrovmRunId,
  type MicrovmControlPeer,
  type MicrovmNetworkLifecycle,
  type MicrovmNetworkPlan,
  type MicrovmNetworkResourceObserver,
  type MicrovmNetworkPlanOptions,
  type MicrovmNetworkReservation,
} from '../microvm/network';
import type { MicrovmVsockClient } from '../microvm/vsock-client';
import type { MicrovmRootfsConfig, MicrovmRootfsPreparer } from '../microvm/rootfs';
import type { CloudHypervisorApiClient } from './api-client';
import type { CloudHypervisorDirectoryExport } from './exports';
import type { CloudHypervisorCgroup, CloudHypervisorResourceLimits } from './launcher';
import type { CloudHypervisorHostToolPaths, runCloudHypervisorPreflight } from './preflight';
import type { VirtiofsdManager, VirtiofsdMountEnforcement } from './virtiofsd';
import type {
  CloudHypervisorCleanupHandle,
  CloudHypervisorCleanupRegistry,
} from './cleanup-registry';
import type { verifyCloudHypervisorConfinement } from './confinement-verifier';
import type {
  CloudHypervisorVmmIdentityManager,
  CloudHypervisorVmmIdentityObserver,
  CloudHypervisorVmmIdentityToolPaths,
} from './vmm-identity';
import type {
  CloudHypervisorEmptyNetworkNamespacePlan,
  CloudHypervisorNetworkLifecycle,
} from './network-namespace';

const API_SOCKET_NAME = 'api.socket';
const VSOCK_SOCKET_NAME = 'awf-vsock.socket';
const KERNEL_RUN_NAME = 'kernel';
const ROOTFS_RUN_NAME = 'rootfs.ext4';
export const CLOUD_HYPERVISOR_LOG_NAME = 'cloud-hypervisor.log';
export const CLOUD_HYPERVISOR_SERIAL_LOG_NAME = 'serial.log';
export const CLOUD_HYPERVISOR_CAPTURE_LIMIT_BYTES = 1024 * 1024;
export const CLOUD_HYPERVISOR_GUEST_VSOCK_PORT = 52;

export type CloudHypervisorWorkloadKind =
  'primary-agent' | 'script-enclave' | 'agent-enclave' | 'server-enclave' | 'browser-enclave';

export interface CloudHypervisorWorkloadIdentity {
  readonly kind: CloudHypervisorWorkloadKind;
  readonly ownerId: string;
  readonly invocationId?: string;
}
/**
 * Private run-directory root, deliberately **outside** `workDir`.
 *
 * `workDir` is created root-owned mode 0700 (it holds `docker-compose.yml`
 * with plaintext secrets — see `validateAndPrepareWorkDir` in
 * `src/config-writer-ownership.ts`), so a non-root process can never traverse into
 * it no matter how a leaf directory underneath it is chowned. Since this
 * backend has no jailer to `chroot()` the launched process (which would
 * make host-side ancestor permissions irrelevant), Cloud Hypervisor must
 * be able to really `stat()`/`open()` its way down to the run directory
 * post-`setpriv`. `/run` is always present, root-owned tmpfs; the two
 * ancestor levels created under it are `0711` (traversable/executable by
 * any uid, but not listable/readable — `ls` still fails), and only the
 * per-run leaf directory is chowned to the non-root target identity with
 * `0700` (so only that identity, or root, can actually read its contents).
 */
export const CLOUD_HYPERVISOR_RUN_ROOT = '/run/awf-cloud-hypervisor';
export const CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT =
  '/var/lib/awf-cloud-hypervisor/trusted-artifacts';
const CGROUP_ROOT = '/sys/fs/cgroup';

export interface CloudHypervisorRunPaths {
  runId: string;
  workloadIdentity?: CloudHypervisorWorkloadIdentity;
  runBaseDir: string;
  runDirectory: string;
  apiSocketPath: string;
  kernelPath: string;
  rootfsPath: string;
  vsockSocketPath: string;
  logPath: string;
  serialLogPath: string;
  virtiofsdShareDirectory: string;
  cgroupPath: string;
}

export interface CloudHypervisorManagerDependencies {
  /** Host-only writer for the read-only OCI disk, after durable run registration. */
  stageServerDisk?(destination: string): Promise<void>;
  /** Host-derived, mount-isolated destination; never accepted from a guest request. */
  enclaveDebugArtifactDirectory?: string;
  /** Root-owned parent that protects retained enclave debug artifacts. */
  enclaveDebugArtifactProtectedRoot?: string;
  enclaveDebugSecrets?: readonly string[];
  createRunPaths?: typeof createCloudHypervisorRunPaths;
  preflight: typeof runCloudHypervisorPreflight;
  launch(
    command: string,
    args: string[],
    options: {
      reject: false;
      stdio: ['ignore', 'pipe', 'pipe'];
      env: NodeJS.ProcessEnv;
      extendEnv: false;
    },
  ): ExecaChildProcess<string>;
  mkdir(directory: string, options: { recursive: true; mode: number }): Promise<unknown>;
  copyFile(source: string, destination: string, flags: number): Promise<void>;
  copySparseFile(rsyncBinaryPath: string, source: string, destination: string): Promise<void>;
  chmod(filePath: string, mode: number): Promise<void>;
  chown(filePath: string, uid: number, gid: number): Promise<void>;
  lstat: typeof fs.lstat;
  realpath: typeof fs.realpath;
  open: typeof fs.open;
  writeFile: typeof fs.writeFile;
  readFileTail(filePath: string, maxBytes: number): Promise<Buffer>;
  access(filePath: string): Promise<void>;
  rm(directory: string, options: { recursive: true; force: true }): Promise<void>;
  sleep(milliseconds: number): Promise<void>;
  createClient(socketPath: string, timeoutMs: number): CloudHypervisorApiClient;
  reserveNetwork(
    runId: string,
    options: MicrovmNetworkPlanOptions,
    tools: CloudHypervisorHostToolPaths,
  ): Promise<MicrovmNetworkReservation>;
  createNetwork(
    plan: MicrovmNetworkPlan,
    tools: CloudHypervisorHostToolPaths,
    reservation: MicrovmNetworkReservation,
    observer?: MicrovmNetworkResourceObserver,
  ): MicrovmNetworkLifecycle;
  createEmptyNetworkNamespace(
    plan: CloudHypervisorEmptyNetworkNamespacePlan,
    tools: CloudHypervisorHostToolPaths,
    observer?: Pick<MicrovmNetworkResourceObserver, 'resourceCreated'>,
  ): CloudHypervisorNetworkLifecycle;
  cleanupRegistry: CloudHypervisorCleanupRegistry;
  createRootfsPreparer(
    config: MicrovmRootfsConfig,
    tools: CloudHypervisorHostToolPaths,
    copyRootfs: (source: string, destination: string) => Promise<void>,
  ): MicrovmRootfsPreparer;
  createVirtiofsdManager(
    binaryPath: string,
    runDirectory: string,
    shareDirectory: string,
    identity: { uid: number; gid: number },
    workspaceIdentity: { uid: number; gid: number },
    cgroup: CloudHypervisorCgroup,
    tools: Pick<CloudHypervisorHostToolPaths, 'mount' | 'umount'>,
    cleanupRecord?: CloudHypervisorCleanupHandle,
  ): VirtiofsdManager;
  createVsockClient(socketPath: string, guestPort: number, timeoutMs: number): MicrovmVsockClient;
  createCgroup(cgroupPath: string, limits: CloudHypervisorResourceLimits): CloudHypervisorCgroup;
  verifyConfinement: typeof verifyCloudHypervisorConfinement;
  createVmmIdentity(
    runId: string,
    tools: CloudHypervisorVmmIdentityToolPaths,
    observer?: CloudHypervisorVmmIdentityObserver,
  ): CloudHypervisorVmmIdentityManager;
  resolveIdentity(): { uid: number; gid: number };
}

export interface CloudHypervisorManagerNetworkConfig {
  infrastructureBridge: string;
  enableApiProxy: boolean;
  apiProxyIp?: string;
  controlPeer?: MicrovmControlPeer;
  controlPeers?: readonly MicrovmControlPeer[];
  hostAliases?: Readonly<Record<string, string>>;
}

export interface CloudHypervisorManagerGuestConfig {
  readonly exports: readonly CloudHypervisorDirectoryExport[];
  /**
   * Host mount-tree enforcement derived from `filesystem.allowWrite`. Absent
   * when no policy was supplied, which keeps virtiofsd staging byte-identical
   * to its pre-policy behaviour.
   */
  readonly mountEnforcement?: VirtiofsdMountEnforcement;
  readonly supervisorBinaryPath: string;
  readonly supervisorSha256: string;
  readonly vsockPort?: number;
  readonly identity?: { uid: number; gid: number };
  /**
   * Guest mount used as the primary agent's workspace. Enclave profiles set
   * this to null because their selected seed/output exports are not a workspace.
   */
  readonly workspaceMount?: '/workspace' | null;
  readonly enclaveResources?: CloudHypervisorEnclaveResourceProfile;
}

export interface CloudHypervisorEnclaveResourceProfile {
  readonly role: 'script' | 'agent';
  readonly memoryMiB: number;
  readonly vcpuCount: number;
  readonly cpuQuotaMilli: number;
  readonly maxProcesses: number;
  readonly tmpfsBytes: number;
  readonly maxFileBytes: number;
  readonly maxOpenFiles: number;
  readonly writableStorageBytes: number;
  readonly uid: number;
  readonly gid: number;
}

export interface CloudHypervisorIdentity {
  uid: number;
  gid: number;
}

export function createCloudHypervisorRunPaths(
  cloudHypervisorBinary: string,
  runId = `awf-${process.pid}-${randomBytes(6).toString('hex')}`,
  workloadIdentity: CloudHypervisorWorkloadIdentity = {
    kind: 'primary-agent',
    ownerId: 'primary-agent',
  },
  invocationStorageRoot?: string,
): CloudHypervisorRunPaths {
  assertSafeMicrovmRunId(runId);
  const runBaseDir = invocationStorageRoot
    ? path.join(invocationStorageRoot, 'runs') : CLOUD_HYPERVISOR_RUN_ROOT;
  // The invocation root already contains the VM identity. Repeating it here
  // would exceed Linux's 108-byte AF_UNIX limit for API/vsock/virtiofsd sockets.
  const runDirectory = invocationStorageRoot
    ? path.join(runBaseDir, 'vm')
    : path.join(runBaseDir, path.basename(cloudHypervisorBinary), runId);
  return {
    runId,
    workloadIdentity,
    runBaseDir,
    runDirectory,
    apiSocketPath: path.join(runDirectory, API_SOCKET_NAME),
    kernelPath: path.join(runDirectory, KERNEL_RUN_NAME),
    rootfsPath: path.join(runDirectory, ROOTFS_RUN_NAME),
    vsockSocketPath: path.join(runDirectory, VSOCK_SOCKET_NAME),
    logPath: path.join(runDirectory, CLOUD_HYPERVISOR_LOG_NAME),
    serialLogPath: path.join(runDirectory, CLOUD_HYPERVISOR_SERIAL_LOG_NAME),
    virtiofsdShareDirectory: invocationStorageRoot
      ? path.join(runBaseDir, 'fs') : path.join(runBaseDir, 'virtiofsd', runId),
    cgroupPath: path.join(CGROUP_ROOT, 'awf-cloud-hypervisor', runId),
  };
}

export function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
