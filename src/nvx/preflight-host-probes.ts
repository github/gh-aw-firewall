import { constants, promises as fs } from 'fs';
import * as path from 'path';

const REQUIRED_CGROUP_CONTROLLERS = ['cpu', 'memory', 'pids'] as const;
const REQUIRED_TOOLS = [
  'bwrap',
  'flock',
  'getfacl',
  'getent',
  'gh',
  'groupdel',
  'id',
  'ip',
  'iptables',
  'mkfs.erofs',
  'mke2fs',
  'nft',
  'setfacl',
  'setpriv',
  'sysctl',
  'useradd',
  'userdel',
] as const;
const TRUSTED_TOOL_DIRECTORIES = ['/usr/sbin', '/usr/bin', '/sbin', '/bin'] as const;

export type NvxHostToolName = typeof REQUIRED_TOOLS[number];
export type NvxHostToolPaths = Readonly<Record<NvxHostToolName, string>>;

export interface NvxTrustedToolResolutionDependencies {
  realpath(filePath: string): Promise<string>;
  lstat(filePath: string): Promise<{
    isFile(): boolean;
    isSymbolicLink(): boolean;
    uid: number;
    mode: number;
  }>;
}

export interface NvxHostProbeDependencies {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly effectiveUid: number;
  access(filePath: string, mode: number): Promise<void>;
  readFile(filePath: string): Promise<string>;
  resolveTool(name: NvxHostToolName): Promise<string>;
}

export async function probeNvxHost(dependencies: NvxHostProbeDependencies): Promise<NvxHostToolPaths> {
  if (dependencies.platform !== 'linux' || dependencies.arch !== 'x64') {
    throw new Error('NVX preview requires a Linux x86_64 host');
  }
  if (dependencies.effectiveUid !== 0) {
    throw new Error('NVX preview requires effective uid 0');
  }
  await dependencies.access('/dev/kvm', constants.R_OK | constants.W_OK);
  const controllers = new Set(
    (await dependencies.readFile('/sys/fs/cgroup/cgroup.controllers'))
      .trim()
      .split(/\s+/),
  );
  for (const controller of REQUIRED_CGROUP_CONTROLLERS) {
    if (!controllers.has(controller)) {
      throw new Error(`NVX preview requires cgroup v2 controller: ${controller}`);
    }
  }
  if (
    !(await dependencies.readFile('/proc/sys/kernel/seccomp/actions_avail'))
      .split(/\s+/)
      .includes('kill_process')
  ) {
    throw new Error('NVX preview requires seccomp kill_process support');
  }

  const toolEntries = await Promise.all(
    REQUIRED_TOOLS.map(async (name) => [name, await dependencies.resolveTool(name)] as const),
  );
  return Object.fromEntries(toolEntries) as unknown as NvxHostToolPaths;
}

export async function resolveTrustedNvxHostTool(
  name: NvxHostToolName | 'docker',
  dependencies: NvxTrustedToolResolutionDependencies = fs,
): Promise<string> {
  for (const directory of TRUSTED_TOOL_DIRECTORIES) {
    const candidate = path.join(directory, name);
    try {
      const resolved = await dependencies.realpath(candidate);
      if (!TRUSTED_TOOL_DIRECTORIES.includes(
        path.dirname(resolved) as typeof TRUSTED_TOOL_DIRECTORIES[number],
      )) {
        continue;
      }
      const stat = await dependencies.lstat(resolved);
      if (
        stat.isFile() &&
        !stat.isSymbolicLink() &&
        stat.uid === 0 &&
        (stat.mode & 0o022) === 0 &&
        (stat.mode & 0o111) !== 0
      ) return resolved;
    } catch {
      // Continue through the bounded PATH.
    }
  }
  throw new Error(`required trusted NVX host tool "${name}" was not found on PATH`);
}
