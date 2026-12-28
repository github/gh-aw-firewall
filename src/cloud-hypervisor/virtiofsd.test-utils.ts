import type { ExecaChildProcess } from 'execa';
import { PassThrough } from 'stream';
import { EventEmitter } from 'events';
import type { CloudHypervisorCgroup } from './launcher';
import { VirtiofsdManager, type VirtiofsdDependencies } from './virtiofsd';
import { VIRTIOFSD_ENVIRONMENT } from './virtiofsd-sandbox';

export const workspace = {
  tag: 'workspace',
  source: '/host/workspace',
  target: '/workspace',
  mode: 'rw' as const,
};
export const cache = {
  tag: 'cache',
  source: '/host/cache',
  target: '/host/cache',
  mode: 'ro' as const,
};
export const STAGED_ROOT = '/run/awf-shares/run/0-workspace';
export const WORKSPACE_IDENTITY = { uid: 1001, gid: 121 };
export const SQUASH_ARGS = [
  '--translate-uid=squash-guest:0:1001:4294967295',
  '--translate-gid=squash-guest:0:121:4294967295',
];

export function processMock(pid: number): ExecaChildProcess<string> {
  const child = Promise.resolve({ exitCode: 0 }) as unknown as ExecaChildProcess<string>;
  Object.assign(child, {
    pid,
    exitCode: null,
    signalCode: null,
    killed: false,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: jest.fn(() => {
      Object.assign(child, { exitCode: 0, killed: true });
      return true;
    }),
  });
  const events = new EventEmitter();
  Object.assign(child, {
    once: events.once.bind(events),
    emit: events.emit.bind(events),
  });
  return child;
}

export function dependencies(
  overrides: Partial<VirtiofsdDependencies> = {},
): VirtiofsdDependencies {
  let pid = 100;
  const launches = new Map<number, string[]>();
  const launch = jest.fn((command: string, args: string[]) => {
    const nextPid = pid++;
    launches.set(nextPid, [command, ...args]);
    return processMock(nextPid);
  });
  const readFile = jest.fn(async (filePath: string) => {
    const match = /^\/proc\/(\d+)\//.exec(filePath);
    const processPid = match ? Number(match[1]) : 0;
    const parentPid = processPid >= 1_000 ? processPid - 1_000 : processPid;
    const isWorker = processPid >= 1_000;
    if (filePath.endsWith('/stat')) {
      const fields = Array(20).fill('0');
      fields[19] = String(processPid * 10);
      return `${processPid} (virtiofsd) ${fields.join(' ')}`;
    }
    if (filePath.endsWith('/children')) return String(parentPid + 1_000);
    if (filePath.endsWith('/comm')) return 'virtiofsd\n';
    if (filePath.endsWith('/cmdline')) return `${(launches.get(parentPid) ?? []).join('\0')}\0`;
    if (filePath.endsWith('/status')) {
      const zero = '0000000000000000';
      const reviewed = '00000000880000db';
      return [
        'Uid:\t0\t0\t0\t0',
        'Gid:\t0\t0\t0\t0',
        `CapInh:\t${zero}`,
        `CapPrm:\t${isWorker ? reviewed : zero}`,
        `CapEff:\t${isWorker ? reviewed : zero}`,
        `CapBnd:\t${zero}`,
        `CapAmb:\t${zero}`,
        `NoNewPrivs:\t${isWorker ? 1 : 0}`,
        `Seccomp:\t${isWorker ? 2 : 0}`,
      ].join('\n');
    }
    if (filePath.endsWith('/environ')) {
      return `${Object.entries(VIRTIOFSD_ENVIRONMENT)
        .map(([name, value]) => `${name}=${value}`).join('\0')}\0`;
    }
    if (filePath.endsWith('/cgroup')) return '0::/awf-cloud-hypervisor/test\n';
    throw Object.assign(new Error(`unexpected read: ${filePath}`), { code: 'ENOENT' });
  });
  return {
    launch,
    lstat: jest.fn().mockResolvedValue({ isSocket: () => true }),
    chown: jest.fn().mockResolvedValue(undefined),
    writeFile: jest.fn().mockResolvedValue(undefined),
    rm: jest.fn().mockResolvedValue(undefined),
    mkdir: jest.fn().mockResolvedValue(undefined),
    rmdir: jest.fn().mockResolvedValue(undefined),
    runTool: jest.fn().mockResolvedValue(undefined),
    captureTool: jest.fn().mockResolvedValue('mount from util-linux 2.39.3 (libmount 2.39.0)'),
    statPath: jest.fn().mockResolvedValue({
      isDirectory: () => true,
      isFile: () => false,
      isSymbolicLink: () => false,
    }),
    assertWritableStorageBound: jest.fn().mockResolvedValue(undefined),
    realpath: jest.fn(async (filePath: string) => filePath),
    readFile,
    readlink: jest.fn(async (filePath: string) => {
      if (filePath.endsWith('/exe')) return '/opt/virtiofsd';
      if (filePath.startsWith('/proc/self/ns/')) return `${filePath.split('/').pop()}:[1]`;
      return `${filePath.split('/').pop()}:[2]`;
    }),
    statIdentity: jest.fn().mockResolvedValue({ dev: 8, ino: 42 }),
    readMountInfo: jest
      .fn()
      .mockResolvedValueOnce(`30 29 0:42 / ${STAGED_ROOT} ro,nosuid,nodev - ext4 /dev/root ro`)
      .mockResolvedValueOnce(`30 29 0:42 / ${STAGED_ROOT} ro,nosuid,nodev - ext4 /dev/root ro`)
      .mockResolvedValue(
        [
          `30 29 0:42 / ${STAGED_ROOT} ro,nosuid,nodev - ext4 /dev/root ro`,
          `31 30 0:43 / ${STAGED_ROOT}/out rw,nosuid,nodev - ext4 /dev/root rw`,
        ].join('\n'),
      ),
    sleep: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

export function manager(
  deps?: VirtiofsdDependencies,
  cgroup?: Pick<CloudHypervisorCgroup, 'assign' | 'cgroupPath'>,
  transcriptSource?: string,
) {
  return new VirtiofsdManager(
    '/opt/virtiofsd',
    '/run/awf/run',
    '/run/awf-shares/run',
    { uid: 1000, gid: 1000 },
    WORKSPACE_IDENTITY,
    cgroup ?? {
      cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
      assign: jest.fn().mockResolvedValue(undefined),
    },
    { mount: '/usr/bin/mount', umount: '/usr/bin/umount' },
    deps,
    undefined,
    transcriptSource,
  );
}

export const enforcement = {
  plans: [
    {
      tag: 'workspace',
      writableOverlays: [
        {
          source: '/host/workspace/out',
          destination: '/host/workspace/out',
          kind: 'directory' as const,
        },
      ],
    },
  ],
};
