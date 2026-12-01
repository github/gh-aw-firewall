import * as path from 'path';
import type { ExecaChildProcess } from 'execa';
import type { CloudHypervisorDirectoryExport } from './exports';
import type { StagedHostMountTree } from './mount-tree';
import type { VirtiofsdStagedMount } from './virtiofsd-mount-staging';
import { VIRTIOFSD_ENVIRONMENT, findForbiddenVirtiofsdOption } from './virtiofsd-sandbox';

const SOCKET_READY_TIMEOUT_MS = 5_000;
const SOCKET_READY_INTERVAL_MS = 25;
const CAPTURE_LIMIT_BYTES = 256 * 1024;

export interface VirtiofsdDevice {
  readonly export: CloudHypervisorDirectoryExport;
  readonly socketPath: string;
  readonly logPath: string;
  readonly evidencePath: string;
}

export interface VirtiofsdLaunchDependencies {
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
  lstat(filePath: string): Promise<{ isSocket(): boolean }>;
  sleep(milliseconds: number): Promise<void>;
}

export interface RunningDaemon extends VirtiofsdDevice {
  readonly process: ExecaChildProcess<string>;
  readonly stdout: BoundedCapture;
  readonly stderr: BoundedCapture;
  readonlyBindPath?: string;
  mountTree?: StagedHostMountTree;
  socketRemoved: boolean;
  cleanupStarted: boolean;
  exit?: {
    code: number | null;
    signal: string | null;
    elapsedMs: number;
    cleanupStarted: boolean;
  };
}

export function launchVirtiofsd(
  binaryPath: string,
  args: string[],
  device: VirtiofsdDevice,
  mount: VirtiofsdStagedMount,
  dependencies: VirtiofsdLaunchDependencies,
): RunningDaemon {
  const child = dependencies.launch(binaryPath, args, {
    reject: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: VIRTIOFSD_ENVIRONMENT,
    extendEnv: false,
  });
  const launchedAt = Date.now();
  const stdout = new BoundedCapture(CAPTURE_LIMIT_BYTES);
  const stderr = new BoundedCapture(CAPTURE_LIMIT_BYTES);
  child.stdout?.on('data', (chunk: Buffer | string) => stdout.append(chunk));
  child.stderr?.on('data', (chunk: Buffer | string) => stderr.append(chunk));
  const daemon: RunningDaemon = {
    ...device,
    process: child,
    stdout,
    stderr,
    readonlyBindPath: mount.readonlyBindPath,
    mountTree: mount.mountTree,
    socketRemoved: false,
    cleanupStarted: false,
  };
  child.once('exit', (code: number | null, signal: string | null) => {
    daemon.exit = {
      code,
      signal,
      elapsedMs: Date.now() - launchedAt,
      cleanupStarted: daemon.cleanupStarted,
    };
  });
  return daemon;
}

export async function waitForVirtiofsdSocket(
  daemon: RunningDaemon,
  dependencies: Pick<VirtiofsdLaunchDependencies, 'lstat' | 'sleep'>,
): Promise<void> {
  const deadline = Date.now() + SOCKET_READY_TIMEOUT_MS;
  do {
    if (daemon.process.exitCode !== null || daemon.process.signalCode !== null) {
      throw new Error(
        `virtiofsd for "${daemon.export.tag}" exited before socket readiness: ${
          daemon.stderr.contents().toString('utf8').trim() || 'no diagnostics'
        }`,
      );
    }
    try {
      const stat = await dependencies.lstat(daemon.socketPath);
      if (!stat.isSocket()) {
        throw new Error(`virtiofsd path is not a Unix socket: ${daemon.socketPath}`);
      }
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await dependencies.sleep(SOCKET_READY_INTERVAL_MS);
  } while (Date.now() < deadline);
  throw new Error(
    `virtiofsd for "${daemon.export.tag}" did not create its socket within ${SOCKET_READY_TIMEOUT_MS}ms`,
  );
}

/**
 * Upper bound of the guest id range squashed by `--translate-uid` /
 * `--translate-gid`: `squash-guest:0:<host id>:4294967295` covers every guest
 * uid/gid, including 0.
 */
const SQUASH_GUEST_ID_COUNT = 4294967295;

export interface VirtiofsdArgOptions {
  /**
   * Host workspace identity that every guest uid/gid (including guest root)
   * is squashed to on create/chown. Must be a resolved, non-root identity.
   */
  readonly workspaceIdentity: { readonly uid: number; readonly gid: number };
  /**
   * Required when the shared directory is a staged mount tree: the guest must
   * see each writable child bind as its own submount instead of a hole in an
   * otherwise read-only tree.
   */
  readonly announceSubmounts?: boolean;
  /** Trusted enclave storage only: preserve guest root on its private transcript export. */
  readonly preserveTranscriptRoot?: boolean;
}

export function buildVirtiofsdArgs(
  directoryExport: CloudHypervisorDirectoryExport,
  socketPath: string,
  sharedDirectory: string,
  options: VirtiofsdArgOptions,
): string[] {
  if (!path.isAbsolute(socketPath)) {
    throw new Error(`virtiofsd socket path must be absolute: ${socketPath}`);
  }
  const uid = assertWorkspaceId('uid', options.workspaceIdentity?.uid);
  const gid = assertWorkspaceId('gid', options.workspaceIdentity?.gid);
  if (options.preserveTranscriptRoot && (directoryExport.tag !== 'enclave-session-state'
      || directoryExport.target !== '/session-state' || directoryExport.mode !== 'rw')) {
    throw new Error('Guest root translation is restricted to the trusted enclave transcript export');
  }
  const firstSquashedId = options.preserveTranscriptRoot ? 1 : 0;
  const args = [
    `--socket-path=${socketPath}`,
    `--shared-dir=${sharedDirectory}`,
    '--sandbox=namespace',
    '--seccomp=kill',
    '--cache=auto',
    '--inode-file-handles=never',
    ...(options.preserveTranscriptRoot ? [
      '--translate-uid=guest:0:0:1',
      '--translate-gid=guest:0:0:1',
    ] : []),
    `--translate-uid=squash-guest:${firstSquashedId}:${uid}:${SQUASH_GUEST_ID_COUNT - firstSquashedId}`,
    `--translate-gid=squash-guest:${firstSquashedId}:${gid}:${SQUASH_GUEST_ID_COUNT - firstSquashedId}`,
    ...(options.announceSubmounts ? ['--announce-submounts'] : []),
  ];
  const forbidden = findForbiddenVirtiofsdOption(args);
  if (forbidden !== undefined) {
    throw new Error(`virtiofsd must not be launched with ${forbidden}`);
  }
  return args;
}

function assertWorkspaceId(kind: 'uid' | 'gid', value: number | undefined): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value >= SQUASH_GUEST_ID_COUNT
  ) {
    throw new Error(
      `virtiofsd requires a resolved non-root workspace ${kind} for guest id squashing; got ${String(value)}`,
    );
  }
  return value;
}

class BoundedCapture {
  private buffer = Buffer.alloc(0);

  constructor(private readonly limit: number) {}

  append(value: Buffer | string): void {
    const chunk = Buffer.isBuffer(value) ? value : Buffer.from(value);
    this.buffer = Buffer.concat([this.buffer, chunk]).subarray(-this.limit);
  }

  contents(): Buffer {
    return this.buffer;
  }
}
