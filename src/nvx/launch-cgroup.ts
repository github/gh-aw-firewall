import type { NvxLaunchExecutorDependencies } from './launch-executor';

export async function readCgroupPids(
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

export function parseMountNamespaceInode(value: string): string {
  const match = /^mnt:\[(\d+)\]$/.exec(value);
  if (!match) throw new Error(`Malformed NVX mount namespace identity: ${value}`);
  return match[1];
}
