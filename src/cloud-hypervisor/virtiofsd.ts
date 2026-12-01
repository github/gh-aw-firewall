import { promises as fs } from 'fs';
import * as path from 'path';
import execa from 'execa';
import type { CloudHypervisorCgroup } from './launcher';
import type { CloudHypervisorDirectoryExport } from './exports';
import type { CloudHypervisorCleanupHandle } from './cleanup-registry';
import { assertBoundedEnclaveWritableExports } from './enclave-storage';
import { formatError } from './backend-utils';
import {
  StagedHostMountTree,
  selectMountPlan,
  assertPlansMatchExports,
  type MountTreeDependencies,
  type MountTreeStats,
  type VirtiofsdExportMountPlan,
  type VirtiofsdMountEnforcement,
} from './mount-tree';
import {
  captureVirtiofsdProcessIdentity,
  verifyVirtiofsdSandbox,
  type VirtiofsdSandboxDependencies,
} from './virtiofsd-sandbox';
import {
  buildVirtiofsdArgs,
  launchVirtiofsd,
  waitForVirtiofsdSocket,
  type RunningDaemon,
  type VirtiofsdDevice,
  type VirtiofsdLaunchDependencies,
} from './virtiofsd-launch';
import { stageVirtiofsdMount } from './virtiofsd-mount-staging';
import { stopVirtiofsdDaemons, type VirtiofsdTeardownDependencies } from './virtiofsd-teardown';

export { buildVirtiofsdArgs } from './virtiofsd-launch';
export type { VirtiofsdArgOptions, VirtiofsdDevice } from './virtiofsd-launch';

export type {
  MountTreeDependencies,
  MountTreeStats,
  VirtiofsdExportMountPlan,
  VirtiofsdMaskOverlay,
  VirtiofsdMountEnforcement,
  VirtiofsdOverlayKind,
  VirtiofsdWritableOverlay,
} from './mount-tree';

export interface VirtiofsdDependencies
  extends MountTreeDependencies, VirtiofsdSandboxDependencies,
    VirtiofsdLaunchDependencies, VirtiofsdTeardownDependencies {
  chown(filePath: string, uid: number, gid: number): Promise<void>;
  writeFile(filePath: string, contents: Buffer | string, options: { mode: number }): Promise<void>;
  mkdir(directory: string, options: { recursive: true; mode: number }): Promise<unknown>;
  rmdir(directory: string): Promise<void>;
  runTool(command: string, args: readonly string[]): Promise<void>;
  captureTool(command: string, args: readonly string[]): Promise<string>;
  statPath(filePath: string): Promise<MountTreeStats>;
  assertWritableStorageBound: typeof assertBoundedEnclaveWritableExports;
  realpath(filePath: string): Promise<string>;
  readMountInfo(): Promise<string>;
}

const defaultDependencies: VirtiofsdDependencies = {
  launch: (command, args, options) => execa(command, args, options),
  lstat: fs.lstat,
  chown: fs.chown,
  writeFile: fs.writeFile,
  readFile: fs.readFile,
  readlink: fs.readlink,
  statIdentity: (filePath) => fs.stat(filePath, { bigint: true }),
  rm: (filePath, options) => fs.rm(filePath, options),
  mkdir: fs.mkdir,
  rmdir: fs.rmdir,
  runTool: async (command, args) => {
    const result = await execa(command, [...args], {
      reject: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
      extendEnv: false,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `${command} ${args.join(' ')} exited with code ${result.exitCode}: ` +
        `${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
  },
  captureTool: async (command, args) => {
    const result = await execa(command, [...args], {
      reject: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
      extendEnv: false,
    });
    if (result.exitCode !== 0) {
      throw new Error(
        `${command} ${args.join(' ')} exited with code ${result.exitCode}: ` +
        `${result.stderr.trim() || result.stdout.trim()}`,
      );
    }
    return result.stdout;
  },
  statPath: fs.lstat,
  assertWritableStorageBound: assertBoundedEnclaveWritableExports,
  realpath: fs.realpath,
  readMountInfo: () => fs.readFile('/proc/self/mountinfo', 'utf8'),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
};

export class VirtiofsdManager {
  static withStorageVerifier(
    verifier: VirtiofsdDependencies['assertWritableStorageBound'],
    transcriptSource: string | undefined,
    ...args: [
      string, string, string, { uid: number; gid: number }, { uid: number; gid: number },
      Pick<CloudHypervisorCgroup, 'assign' | 'cgroupPath'>,
      { readonly mount: string; readonly umount: string }, CloudHypervisorCleanupHandle?,
    ]
  ): VirtiofsdManager {
    const [binary, run, share, identity, workspace, cgroup, tools, cleanup] = args;
    return new VirtiofsdManager(binary, run, share, identity, workspace, cgroup, tools,
      { ...defaultDependencies, assertWritableStorageBound: verifier }, cleanup, transcriptSource);
  }
  private readonly running: RunningDaemon[] = [];
  private readonly diagnosticDevices: VirtiofsdDevice[] = [];
  /** Mount trees whose staging failed with residue that still needs unmounting. */
  private readonly orphanedMountTrees: StagedHostMountTree[] = [];

  constructor(
    private readonly binaryPath: string,
    private readonly runDirectory: string,
    private readonly shareDirectory: string,
    private readonly identity: { uid: number; gid: number },
    /**
     * Host uid/gid of the workspace user. Every guest uid/gid used to create a
     * file or set an owner in an export is squashed to this identity.
     */
    private readonly workspaceIdentity: { uid: number; gid: number },
    private readonly cgroup: Pick<CloudHypervisorCgroup, 'assign' | 'cgroupPath'>,
    private readonly tools: { readonly mount: string; readonly umount: string },
    private readonly dependencies: VirtiofsdDependencies = defaultDependencies,
    private readonly cleanupRecord?: CloudHypervisorCleanupHandle,
    private readonly transcriptSource?: string,
  ) {}

  /**
   * Starts one virtiofsd per export. When `enforcement` supplies a plan for an
   * export tag, that export is served from a private, recursively read-only
   * staged host mount tree with writable child binds. Without a plan the export
   * is staged exactly as before. A plan naming an export that does not exist is
   * an error rather than a silent downgrade to unrestricted read-write.
   */
  async start(
    exports: readonly CloudHypervisorDirectoryExport[],
    enforcement?: VirtiofsdMountEnforcement,
    writableStorageLimitBytes?: number,
  ): Promise<VirtiofsdDevice[]> {
    try {
      assertPlansMatchExports(enforcement, exports);
      if (writableStorageLimitBytes !== undefined) {
        await this.dependencies.assertWritableStorageBound(exports, writableStorageLimitBytes);
      }
      for (const [index, directoryExport] of exports.entries()) {
        await this.startOne(directoryExport, index, selectMountPlan(enforcement, directoryExport.tag));
      }
      return this.running.map(({ export: item, socketPath, logPath, evidencePath }) => ({
        export: item,
        socketPath,
        logPath,
        evidencePath,
      }));
    } catch (error) {
      try {
        await this.stop();
      } catch (cleanupError) {
        throw new Error(
          `virtiofsd startup failed: ${formatError(error)}; cleanup failed: ${formatError(cleanupError)}`,
        );
      }
      throw error;
    }
  }

  async stop(): Promise<void> {
    await stopVirtiofsdDaemons(
      this.running, this.orphanedMountTrees, this.shareDirectory, this.tools, this.dependencies,
    );
  }

  getDiagnosticDevices(): VirtiofsdDevice[] {
    return this.diagnosticDevices.map((device) => ({ ...device }));
  }

  private async startOne(
    directoryExport: CloudHypervisorDirectoryExport,
    index: number,
    plan?: VirtiofsdExportMountPlan,
  ): Promise<void> {
    const socketPath = path.join(this.runDirectory, `virtiofs-${index}.sock`);
    const logPath = path.join(this.runDirectory, `virtiofs-${index}.log`);
    const evidencePath = path.join(this.runDirectory, `virtiofs-${index}-confinement.json`);
    const stagedMount = await stageVirtiofsdMount({
      directoryExport,
      rootPath: path.join(this.shareDirectory, `${index}-${directoryExport.tag}`),
      plan,
      tools: this.tools,
      dependencies: this.dependencies,
      orphanedMountTrees: this.orphanedMountTrees,
    });
    const { sharedDirectory, mountTree } = stagedMount;
    const args = buildVirtiofsdArgs(directoryExport, socketPath, sharedDirectory, {
      announceSubmounts: mountTree !== undefined,
      workspaceIdentity: this.workspaceIdentity,
      preserveTranscriptRoot: directoryExport.tag === 'enclave-session-state'
        && directoryExport.target === '/session-state' && directoryExport.mode === 'rw'
        && directoryExport.source === this.transcriptSource,
    });
    const cleanupKey = `virtiofsd-${index}`;
    const workerCleanupKey = `${cleanupKey}-worker`;
    const expectedExecutable = await this.dependencies.realpath(this.binaryPath);
    await this.cleanupRecord?.prepareProcess(
      cleanupKey,
      expectedExecutable,
      socketPath,
      sharedDirectory,
    );
    await this.cleanupRecord?.prepareProcess(
      workerCleanupKey,
      expectedExecutable,
      socketPath,
      sharedDirectory,
    );
    const daemon = launchVirtiofsd(this.binaryPath, args, {
      export: directoryExport,
      socketPath,
      logPath,
      evidencePath,
    }, stagedMount, this.dependencies);
    const child = daemon.process;
    this.running.push(daemon);
    this.diagnosticDevices.push({
      export: directoryExport,
      socketPath,
      logPath,
      evidencePath,
    });
    if (!child.pid) throw new Error(`virtiofsd for "${directoryExport.tag}" did not expose a PID`);
    await this.cgroup.assign(child.pid);
    const parentIdentity = await captureVirtiofsdProcessIdentity(child.pid, this.dependencies);
    await waitForVirtiofsdSocket(daemon, this.dependencies);
    const workerIdentity = await verifyVirtiofsdSandbox({
      exportTag: directoryExport.tag,
      parentIdentity,
      expectedExecutable,
      socketPath,
      sharedDirectory,
      requiredArguments: args.filter((arg) => arg.startsWith('--translate-')),
      cgroupPath: this.cgroup.cgroupPath,
      evidencePath,
      assignToCgroup: (pid) => this.cgroup.assign(pid),
    }, this.dependencies);
    await this.cleanupRecord?.captureProcess(cleanupKey, child.pid);
    await this.cleanupRecord?.captureProcess(workerCleanupKey, workerIdentity.pid);
    await this.dependencies.chown(socketPath, this.identity.uid, this.identity.gid);
  }
}
