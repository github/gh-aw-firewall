import * as path from 'path';
import { verifyStableThreadSet } from '../confinement-thread-verification';
import { isMissingProcEntryError } from '../proc-fs-errors';
import { assertIdentity } from './confinement-assertions';
import type { NvxLaunchConfinementPolicy } from './confinement-launch-command';
import type { NvxConfinementVerifierDependencies } from './confinement-verify';
import {
  parseNumericEntries,
  parseNumericFields,
  parseProcessStartTime,
  parseSingleNumber,
  parseStatus,
} from './confinement-verify-parsers';

const MAX_VERIFIED_THREADS = 256;

interface NvxThreadVerificationOptions {
  readonly openvmmPid: number;
  readonly identity: { readonly uid: number; readonly gid: number };
  readonly launchPolicy: NvxLaunchConfinementPolicy;
}

export async function verifyNvxThreads(
  procDirectory: string,
  options: NvxThreadVerificationOptions,
  dependencies: NvxConfinementVerifierDependencies,
): Promise<{ verifyFinalThreadSet(): Promise<number> }> {
  const taskDirectory = path.join(procDirectory, 'task');
  const readTaskStartTime = async (taskId: number): Promise<string | undefined> => {
    try {
      return parseProcessStartTime(
        await dependencies.readFile(path.join(taskDirectory, String(taskId), 'stat'), 'utf8'),
      );
    } catch (error) {
      if (taskId !== options.openvmmPid && isMissingProcEntryError(error)) return undefined;
      throw error;
    }
  };
  const verifyTask = async (taskId: number): Promise<string | undefined> => {
    const startTime = await readTaskStartTime(taskId);
    if (startTime === undefined) return undefined;
    try {
      verifyStatus(
        parseStatus(
          await dependencies.readFile(path.join(taskDirectory, String(taskId), 'status'), 'utf8'),
        ),
        taskId,
        options,
      );
    } catch (error) {
      if (taskId !== options.openvmmPid && isMissingProcEntryError(error)) return undefined;
      throw error;
    }
    return startTime;
  };
  const taskIds = readTaskIds(await dependencies.readdir(taskDirectory));
  const taskStartTimes = new Map<number, string>();
  for (const taskId of taskIds) {
    const startTime = await verifyTask(taskId);
    if (startTime !== undefined) taskStartTimes.set(taskId, startTime);
  }

  return {
    async verifyFinalThreadSet(): Promise<number> {
      // OpenVMM legitimately creates and retires worker threads while it initialises.
      // /proc/<pid>/task only lists members of this thread group, so exited threads are
      // dropped and new or recycled TIDs are verified before being accepted.
      const finalTaskIds = readTaskIds(await dependencies.readdir(taskDirectory));
      if (!finalTaskIds.includes(options.openvmmPid)) {
        throw new Error(`NVX confinement final task set is missing main thread ${options.openvmmPid}`);
      }
      return verifyStableThreadSet({
        finalTaskIds,
        taskStartTimes,
        readTaskStartTime,
        verifyTask,
      });
    },
  };
}

function readTaskIds(entries: readonly string[]): number[] {
  const taskIds = parseNumericEntries(entries, 'task');
  if (taskIds.length > MAX_VERIFIED_THREADS) {
    throw new Error(
      `NVX OpenVMM has ${taskIds.length} threads, exceeding the ` +
      `${MAX_VERIFIED_THREADS}-thread verification limit`,
    );
  }
  return taskIds;
}

function verifyStatus(
  status: Readonly<Record<string, string>>,
  taskId: number,
  options: NvxThreadVerificationOptions,
): void {
  if (parseSingleNumber(status.Pid, 'Pid') !== taskId) {
    throw new Error(`NVX OpenVMM thread ${taskId} reports a different PID`);
  }
  if (parseSingleNumber(status.Tgid, 'Tgid') !== options.openvmmPid) {
    throw new Error(`NVX OpenVMM thread ${taskId} reports a different thread group`);
  }
  assertIdentity(parseNumericFields(status.Uid ?? '', 'UID'), options.identity.uid, 'UID', taskId);
  assertIdentity(parseNumericFields(status.Gid ?? '', 'GID'), options.identity.gid, 'GID', taskId);
  if (parseNumericFields(status.Groups ?? '', 'Groups').length !== 0) {
    throw new Error(`NVX OpenVMM thread ${taskId} retained supplementary groups`);
  }
  for (const [field, expected] of [
    ['CapInh', options.launchPolicy.capabilities.inheritable],
    ['CapPrm', options.launchPolicy.capabilities.permitted],
    ['CapEff', options.launchPolicy.capabilities.effective],
    ['CapBnd', options.launchPolicy.capabilities.bounding],
    ['CapAmb', options.launchPolicy.capabilities.ambient],
  ] as const) {
    if ((status[field] ?? '').toLowerCase() !== expected) {
      throw new Error(`NVX OpenVMM thread ${taskId} has unexpected ${field}`);
    }
  }
  if (status.NoNewPrivs !== '1') {
    throw new Error(`NVX OpenVMM thread ${taskId} does not have no_new_privs`);
  }
  if (status.Seccomp !== '2') {
    throw new Error(`NVX OpenVMM thread ${taskId} does not have seccomp filter mode 2`);
  }
}
