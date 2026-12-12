import { constants, promises as fs } from 'fs';
import type { FileHandle } from 'fs/promises';
import { createHash } from 'crypto';
import { spawn, type ChildProcess } from 'child_process';
import type { Readable, Writable } from 'stream';
import {
  NvxPreparedExecution,
  type NvxOneShotExecutionRequest,
  type NvxOneShotExecutionResult,
  type NvxProcessResult,
} from './one-shot-adapter';
import type { NvxLaunchExecutor, NvxLaunchHooks } from './manager';
import type { NvxPhase3dLaunchPlan } from './runtime-lifecycle';
import {
  buildOpenvmmSeccompFilter,
  DENIED_X86_64_SYSCALLS,
  X32_SYSCALL_BIT,
} from './openvmm-seccomp';
import { endStream, pump } from './supervised-streams';
import { readSandboxStatus } from './sandbox-status';
import { readSupervisedStatus, type NvxReadyIdentity } from './supervised-status';
import { resolveNvxHostPids } from './confinement-host-pids';
import { parseProcessStartTime } from './confinement-verify-parsers';

const TERMINATION_GRACE_MS = 11_000;
const READINESS_TIMEOUT_MS = 120_000;

type NvxLaunchChild = Omit<ChildProcess, 'stdio'> & {
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  stdio: [
    Writable | null,
    Readable | null,
    Readable | null,
    Writable | null,
    Readable | null,
    Writable | null,
    null,
    null,
    Readable | null,
    Writable | null,
  ];
};

interface NvxLaunchOptions {
  readonly plan: NvxPhase3dLaunchPlan;
  readonly request: NvxOneShotExecutionRequest;
  readonly hooks: NvxLaunchHooks;
}

interface OpenvmmLaunch {
  readonly pid: number;
  readonly workloadGate: Writable;
  readonly nvxStatus: Readable;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly sandboxGate: Writable;
  readonly sandboxStatus: Readable;
  readonly exit: ReturnType<typeof waitForExit>;
  hasExited(): boolean;
}

interface LaunchSupervision {
  readonly timedOut: boolean;
  readonly cancelled: boolean;
  interrupted(): boolean;
  dispose(): void;
}

export interface NvxLaunchExecutorDependencies {
  spawn(
    command: string,
    args: readonly string[],
    options: {
      cwd: string;
      env: NodeJS.ProcessEnv;
      detached: boolean;
      stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', number, number, 'pipe', 'pipe'];
    },
  ): NvxLaunchChild;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  writeFile(filePath: string, contents: string): Promise<void>;
  readlink(filePath: string): Promise<string>;
  stat(filePath: string): Promise<{ dev: bigint; ino: bigint }>;
  open(filePath: string, flags: number): Promise<FileHandle>;
  kill(pid: number, signal: NodeJS.Signals): void;
  sleep(milliseconds: number): Promise<void>;
  prepareExecution(
    request: NvxOneShotExecutionRequest,
    outcomePath: string,
  ): Promise<Pick<NvxPreparedExecution, 'onStdout' | 'onStderr' | 'finish'>>;
}

const defaultDependencies: NvxLaunchExecutorDependencies = {
  spawn: (command, args, options) =>
    spawn(command, [...args], options) as unknown as NvxLaunchChild,
  readFile: fs.readFile,
  writeFile: fs.writeFile,
  readlink: fs.readlink,
  stat: (filePath) => fs.stat(filePath, { bigint: true }),
  open: fs.open,
  kill: (pid, signal) => process.kill(pid, signal),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds).unref()),
  prepareExecution: (request, outcomePath) =>
    NvxPreparedExecution.create(request, outcomePath),
};

export class SupervisedNvxLaunchExecutor implements NvxLaunchExecutor {
  private child: NvxLaunchChild | undefined;
  private sandboxPid: number | undefined;
  private launcherExited = false;
  private exit: ReturnType<typeof waitForExit> | undefined;
  private cgroupPath: string | undefined;
  private terminating: Promise<void> | undefined;

  constructor(
    private readonly dependencies: NvxLaunchExecutorDependencies = defaultDependencies,
  ) {}

  async execute(options: NvxLaunchOptions): Promise<NvxOneShotExecutionResult> {
    if (this.child) throw new Error('NVX executor already has an active launch');
    const prepared = await this.dependencies.prepareExecution(
      options.request,
      options.plan.outcomePath,
    );
    const launch = await this.startLaunch(options);
    const output = Promise.all([
      pump(launch.stdout, (chunk) => prepared.onStdout(chunk)),
      pump(launch.stderr, (chunk) => prepared.onStderr(chunk)),
    ]);
    void output.catch(() => undefined);
    const sandboxStatus = readSandboxStatus(launch.sandboxStatus);
    const status = readSupervisedStatus(launch.nvxStatus);
    const supervision = this.supervise(options.request, launch.hasExited);

    try {
      await this.waitForReadiness(options, launch, sandboxStatus.pid, status.ready);
      if (supervision.interrupted() || this.terminating || launch.hasExited() || status.ended()) {
        throw new Error('NVX stopped before workload release');
      }
      await endStream(launch.workloadGate, Buffer.from([1]));
      const [processResult, terminal] = await Promise.all([
        this.finishLaunch(launch.exit, supervision, [sandboxStatus.completed]),
        status.completed,
        output,
      ]);
      return await prepared.finish(processResult, terminal);
    } catch (error) {
      await this.stopLaunch(!launch.workloadGate.writableEnded);
      if (supervision.interrupted()) {
        await output;
        const processResult = await this.finishLaunch(launch.exit, supervision, [
          sandboxStatus.completed.catch(() => undefined),
        ]);
        return prepared.finish(processResult);
      }
      throw error;
    } finally {
      supervision.dispose();
      this.resetLaunch();
    }
  }

  private async startLaunch(options: NvxLaunchOptions): Promise<OpenvmmLaunch> {
    const images = await openCheckedImages(options.request, this.dependencies);
    this.cgroupPath = options.plan.layout.cgroupPath;
    let child: NvxLaunchChild;
    let exit: ReturnType<typeof waitForExit>;
    try {
      try {
        child = this.dependencies.spawn(
          options.plan.launchCommand.command,
          options.plan.launchCommand.args,
          {
            cwd: options.plan.layout.runDirectory,
            env: {
              PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
              LANG: 'C.UTF-8',
              LC_ALL: 'C.UTF-8',
              OPENVMM_LOG: 'off',
              TERM: 'dumb',
            },
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe', images[0].fd, images[1].fd, 'pipe', 'pipe'],
          },
        );
        this.child = child;
        exit = waitForExit(child).then((result) => {
          this.launcherExited = true;
          return result;
        });
        this.exit = exit;
        void exit.catch(() => undefined);
      } finally {
        await closeImages(images);
      }
      if (
        !child.pid ||
        !child.stdio[3] ||
        !child.stdio[4] ||
        !child.stdio[5] ||
        !child.stdio[8] ||
        !child.stdio[9]
      ) {
        throw new Error('NVX executor did not receive required process file descriptors');
      }
      await endStream(
        child.stdio[5],
        buildOpenvmmSeccompFilter(options.plan.launchCommand.allowCallerMount),
      );
      return {
        pid: child.pid,
        nvxStatus: child.stdio[8],
        workloadGate: child.stdio[9],
        stdout: child.stdout,
        stderr: child.stderr,
        sandboxGate: child.stdio[3],
        sandboxStatus: child.stdio[4],
        exit,
        hasExited: () => this.launcherExited,
      };
    } catch (error) {
      try {
        await this.terminate();
      } finally {
        this.resetLaunch();
      }
      throw error;
    }
  }

  private async waitForReadiness(
    options: NvxLaunchOptions,
    launch: OpenvmmLaunch,
    sandboxPidReported: Promise<number>,
    ready: Promise<NvxReadyIdentity>,
  ): Promise<void> {
    let active = true;
    let timer: NodeJS.Timeout | undefined;
    const assertActive = (): void => {
      if (!active) throw new Error('NVX readiness admission is no longer active');
    };
    try {
      await Promise.race([
        this.admitLaunch(options, launch, sandboxPidReported, ready, assertActive),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            active = false;
            reject(new Error('NVX readiness timed out before workload release'));
          }, READINESS_TIMEOUT_MS);
        }),
      ]);
    } finally {
      active = false;
      clearTimeout(timer);
    }
  }

  private async admitLaunch(
    options: NvxLaunchOptions,
    launch: OpenvmmLaunch,
    sandboxPidReported: Promise<number>,
    ready: Promise<NvxReadyIdentity>,
    assertActive: () => void,
  ): Promise<void> {
    await options.hooks.launcherStarted(launch.pid);
    assertActive();
    const sandboxPid = await Promise.race([
      sandboxPidReported,
      rejectOnExit(launch.exit, 'before Bubblewrap reported its sandbox PID'),
    ]);
    assertActive();
    await options.hooks.sandboxStarted(sandboxPid);
    assertActive();
    this.sandboxPid = sandboxPid;
    launch.sandboxGate.end();

    const identity = await Promise.race([
      ready,
      rejectOnExit(launch.exit, 'before NVX reported readiness'),
    ]);
    assertActive();
    const { openvmmPid } = await resolveNvxHostPids({
      cgroupPath: options.plan.layout.cgroupPath,
      launcherPid: launch.pid,
      sandboxPid,
      reportedPid: identity.pid,
      startTimeTicks: identity.startTime,
      nvxRoot: options.request.nvxRoot,
    }, this.dependencies);
    assertActive();
    const mountNamespace = await this.dependencies.readlink(`/proc/${openvmmPid}/ns/mnt`);
    assertActive();
    const mountNamespaceInode = parseMountNamespaceInode(mountNamespace);
    await options.hooks.openvmmReady(openvmmPid, mountNamespaceInode);
    assertActive();
    const stat = await this.dependencies.readFile(`/proc/${openvmmPid}/stat`, 'utf8');
    assertActive();
    if (parseProcessStartTime(stat) !== String(identity.startTime)) {
      throw new Error('NVX OpenVMM start time changed during admission');
    }
  }

  private supervise(request: NvxOneShotExecutionRequest, hasExited: () => boolean): LaunchSupervision {
    let timedOut = false;
    let cancelled = false;
    let timeout: NodeJS.Timeout | undefined;
    const terminateFor = (reason: 'timeout' | 'cancelled'): void => {
      if (timedOut || cancelled) return;
      timedOut = reason === 'timeout';
      cancelled = reason === 'cancelled';
      void this.terminate().catch(() => undefined);
    };
    if (request.timeoutMs !== undefined) {
      timeout = setTimeout(() => {
        if (!hasExited()) terminateFor('timeout');
      }, request.timeoutMs);
    }
    const onAbort = (): void => terminateFor('cancelled');
    request.abortSignal?.addEventListener('abort', onAbort, { once: true });
    if (request.abortSignal?.aborted) onAbort();

    return {
      get timedOut() { return timedOut; },
      get cancelled() { return cancelled; },
      interrupted: () => timedOut || cancelled,
      dispose: () => {
        clearTimeout(timeout);
        request.abortSignal?.removeEventListener('abort', onAbort);
      },
    };
  }

  private async finishLaunch(
    exit: ReturnType<typeof waitForExit>,
    supervision: LaunchSupervision,
    completed: readonly Promise<void>[],
  ): Promise<NvxProcessResult> {
    const processExit = await exit;
    if (supervision.interrupted() || processExit.signal) await this.terminate();
    await Promise.all(completed);
    return {
      exitCode: processExit.exitCode,
      signal: processExit.signal,
      timedOut: supervision.timedOut,
      cancelled: supervision.cancelled,
    };
  }

  private resetLaunch(): void {
    this.child = undefined;
    this.launcherExited = false;
    this.sandboxPid = undefined;
    this.exit = undefined;
    this.cgroupPath = undefined;
    this.terminating = undefined;
  }

  async terminate(): Promise<void> {
    return this.stopLaunch(false);
  }

  private async stopLaunch(withhold: boolean): Promise<void> {
    if (this.terminating) return this.terminating;
    const child = this.child;
    const cgroupPath = this.cgroupPath;
    if (!child?.pid && !cgroupPath) return;
    this.terminating = (async () => {
      const gate = child?.stdio[9];
      if (gate && !gate.writableEnded) gate.end();
      if (this.sandboxPid && this.exit && !this.launcherExited) {
        // An admission failure uses EOF so NVX can report workload-withheld.
        // Cancellation targets only NVX, not OpenVMM or the Bubblewrap monitor.
        if (!withhold) {
          try {
            this.dependencies.kill(this.sandboxPid, 'SIGINT');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          }
        }
        await Promise.race([this.exit.catch(() => undefined), this.dependencies.sleep(TERMINATION_GRACE_MS)]);
      }
      await this.killLaunch(this.launcherExited ? undefined : child?.pid, cgroupPath);
    })();
    return this.terminating;
  }

  private async killLaunch(
    launcherPid: number | undefined,
    cgroupPath: string | undefined,
  ): Promise<void> {
    if (cgroupPath) {
      try {
        await this.dependencies.writeFile(`${cgroupPath}/cgroup.kill`, '1');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'EOPNOTSUPP') throw error;
      }
    }
    const pids = cgroupPath
      ? await readCgroupPids(cgroupPath, this.dependencies).catch(() => [])
      : [];
    for (const pid of [...new Set(pids)].sort((left, right) => right - left)) {
      try {
        this.dependencies.kill(pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    if (launcherPid) {
      try {
        this.dependencies.kill(-launcherPid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  }
}

async function closeImages(images: readonly FileHandle[]): Promise<void> {
  const results = await Promise.allSettled(images.map((image) => image.close()));
  const failure = results.find((result) => result.status === 'rejected');
  if (failure?.status === 'rejected') throw failure.reason;
}

async function openCheckedImages(
  request: NvxOneShotExecutionRequest,
  dependencies: Pick<NvxLaunchExecutorDependencies, 'open'>,
): Promise<readonly [FileHandle, FileHandle]> {
  const images: FileHandle[] = [];
  try {
    const layers = request.filesystem.layers;
    if (layers.length !== 1 || layers[0].role !== 'distro') {
      throw new Error('NVX checked image handoff requires exactly one distro layer');
    }
    const distro = await dependencies.open(
      layers[0].path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    images.push(distro);
    const distroStat = await distro.stat();
    if (!distroStat.isFile() || (distroStat.mode & 0o7777) !== 0o400 ||
      !Number.isSafeInteger(distroStat.size) || distroStat.size < 1) {
      throw new Error('NVX checked distro image must be a nonempty regular file with mode 0400');
    }
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(1024 * 1024);
    let position = 0;
    while (position < distroStat.size) {
      const { bytesRead } = await distro.read(
        buffer, 0, Math.min(buffer.length, distroStat.size - position), position,
      );
      if (!bytesRead) throw new Error('NVX distro image size changed during descriptor verification');
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const afterHash = await distro.stat();
    if (afterHash.size !== distroStat.size || afterHash.mode !== distroStat.mode ||
      afterHash.mtimeMs !== distroStat.mtimeMs || afterHash.ctimeMs !== distroStat.ctimeMs ||
      hash.digest('hex') !== layers[0].sha256) {
      throw new Error('NVX distro image digest changed after preparation');
    }
    const scratch = await dependencies.open(
      request.filesystem.scratch.path,
      constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    images.push(scratch);
    const scratchStat = await scratch.stat();
    if (!scratchStat.isFile() || (scratchStat.mode & 0o7777) !== 0o600 ||
      !Number.isSafeInteger(scratchStat.size) || scratchStat.size < 1 ||
      scratchStat.size !== request.filesystem.scratch.sizeBytes) {
      throw new Error('NVX checked scratch image must be a regular file with mode 0600 and the prepared size');
    }
    return [distro, scratch];
  } catch (error) {
    await closeImages(images);
    throw error;
  }
}

async function readCgroupPids(
  cgroupPath: string,
  dependencies: Pick<NvxLaunchExecutorDependencies, 'readFile'>,
): Promise<number[]> {
  const contents = await dependencies.readFile(`${cgroupPath}/cgroup.procs`, 'utf8');
  return contents.split(/\r?\n/).filter(Boolean).map((value) => {
    if (!/^\d+$/.test(value)) throw new Error(`Malformed NVX cgroup PID: ${value}`);
    const pid = Number(value);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      throw new Error(`Unsafe NVX cgroup PID: ${value}`);
    }
    return pid;
  });
}

function parseMountNamespaceInode(value: string): string {
  const match = /^mnt:\[(\d+)\]$/.exec(value);
  if (!match) throw new Error(`Malformed NVX mount namespace identity: ${value}`);
  return match[1];
}

function waitForExit(child: NvxLaunchChild): Promise<{
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}> {
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }));
  });
}

async function rejectOnExit(
  exit: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>,
  context: string,
): Promise<never> {
  const result = await exit;
  throw new Error(
    `NVX launcher exited ${context}: code=${String(result.exitCode)} signal=${String(result.signal)}`,
  );
}

/** @internal Exposed only for focused policy and descriptor tests. */
// ts-prune-ignore-next
export const testHelpers = {
  deniedX86_64Syscalls: DENIED_X86_64_SYSCALLS,
  deniedWithoutCallerMount: [...DENIED_X86_64_SYSCALLS, 122, 123],
  buildOpenvmmSeccompFilter,
  openCheckedImages,
  x32SyscallBit: X32_SYSCALL_BIT,
};
