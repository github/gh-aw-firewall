import * as path from 'path';
import type { NvxCgroupLimits } from './confinement-launch-command';
import type {
  NvxConfinementEvidence,
  NvxConfinementVerifierDependencies,
} from './confinement-verify';
import { parseNumericLines, parseUnifiedCgroup } from './confinement-verify-parsers';

const SYSTEM_CGROUP_ROOT = '/sys/fs/cgroup';

export async function verifyNvxCgroup(
  procDirectory: string,
  options: {
    readonly expectedCgroupPids: readonly number[];
    readonly cgroupPath: string;
    readonly cgroupLimits: NvxCgroupLimits;
  },
  dependencies: NvxConfinementVerifierDependencies,
): Promise<NvxConfinementEvidence['cgroup']> {
  const membership = parseUnifiedCgroup(
    await dependencies.readFile(path.join(procDirectory, 'cgroup'), 'utf8'),
  );
  const expectedMembership = path.relative(SYSTEM_CGROUP_ROOT, options.cgroupPath);
  if (membership !== `/${expectedMembership}`) {
    throw new Error(
      `NVX confinement found cgroup ${membership}, expected /${expectedMembership}`,
    );
  }
  const processIds = parseNumericLines(
    await dependencies.readFile(path.join(options.cgroupPath, 'cgroup.procs'), 'utf8'),
    'cgroup.procs',
  );
  const expectedPids = [...new Set(options.expectedCgroupPids)].sort((a, b) => a - b);
  if (processIds.join(',') !== expectedPids.join(',')) {
    throw new Error(
      `NVX confinement found cgroup PIDs ${processIds.join(',') || 'none'}, ` +
      `expected ${expectedPids.join(',') || 'none'}`,
    );
  }
  const observedLimits: NvxCgroupLimits = {
    memoryMax: (await dependencies.readFile(
      path.join(options.cgroupPath, 'memory.max'),
      'utf8',
    )).trim(),
    cpuMax: (await dependencies.readFile(
      path.join(options.cgroupPath, 'cpu.max'),
      'utf8',
    )).trim(),
    pidsMax: (await dependencies.readFile(
      path.join(options.cgroupPath, 'pids.max'),
      'utf8',
    )).trim(),
  };
  for (const key of ['memoryMax', 'cpuMax', 'pidsMax'] as const) {
    if (observedLimits[key] !== options.cgroupLimits[key]) {
      throw new Error(
        `NVX confinement found ${key}=${observedLimits[key]}, ` +
        `expected ${options.cgroupLimits[key]}`,
      );
    }
  }
  return { path: options.cgroupPath, membership, processIds, limits: observedLimits };
}
