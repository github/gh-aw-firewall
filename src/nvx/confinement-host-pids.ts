import * as path from 'path';
import {
  parseNumericFields,
  parseNumericLines,
  parseProcessStartTime,
  parseSingleNumber,
  parseStatus,
} from './confinement-verify-parsers';

interface ProcessDependencies {
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  stat(filePath: string): Promise<{ dev: bigint; ino: bigint }>;
}

// Never use the namespace-local PID from NVX as a host /proc path. With
// --as-pid-1 the only other member of this run's cgroup must be its child.
export async function resolveNvxHostPids(options: {
  readonly cgroupPath: string;
  readonly launcherPid: number;
  readonly sandboxPid: number;
  readonly reportedPid: number;
  readonly startTimeTicks: number;
  readonly nvxRoot: string;
}, dependencies: ProcessDependencies): Promise<{ supervisorPid: number; openvmmPid: number }> {
  const { launcherPid, sandboxPid, reportedPid, nvxRoot } = options;
  const pids = parseNumericLines(
    await dependencies.readFile(path.join(options.cgroupPath, 'cgroup.procs'), 'utf8'),
    'cgroup.procs',
  );
  const candidates = pids.filter((pid) => pid !== launcherPid && pid !== sandboxPid);
  if (pids.length !== 3 || !pids.includes(launcherPid) || !pids.includes(sandboxPid) ||
      candidates.length !== 1 || candidates[0] <= 0 || launcherPid === sandboxPid) {
    throw new Error('Unexpected NVX cgroup membership at readiness');
  }
  const [openvmmPid] = candidates;
  for (const [pid, name] of [[sandboxPid, 'nvx'], [openvmmPid, 'openvmm']] as const) {
    const expected = await dependencies.stat(path.join(nvxRoot, name));
    const observed = await dependencies.stat(`/proc/${pid}/exe`);
    if (observed.dev !== expected.dev || observed.ino !== expected.ino) {
      throw new Error(`NVX ready process does not match the trusted ${name} executable`);
    }
  }
  const status = parseStatus(await dependencies.readFile(`/proc/${openvmmPid}/status`, 'utf8'));
  const ids = parseNumericFields(status.NSpid ?? '', 'NSpid');
  if (parseSingleNumber(status.PPid, 'PPid') !== sandboxPid ||
      ids.length !== 2 || ids[0] !== openvmmPid || ids[1] !== reportedPid) {
    throw new Error('NVX ready OpenVMM PID does not match its sandbox namespace');
  }
  const ticks = parseProcessStartTime(await dependencies.readFile(`/proc/${openvmmPid}/stat`, 'utf8'));
  if (ticks !== String(options.startTimeTicks)) {
    throw new Error('NVX ready OpenVMM start time mismatch');
  }
  return { supervisorPid: sandboxPid, openvmmPid };
}
