import type { ExecaChildProcess } from 'execa';
import { PassThrough } from 'stream';
import { EventEmitter } from 'events';
import type { CloudHypervisorCgroup } from './launcher';
import type { CloudHypervisorCleanupHandle } from './cleanup-registry';
import {
  VirtiofsdManager,
  buildVirtiofsdArgs,
  type VirtiofsdDependencies,
} from './virtiofsd';
import {
  VIRTIOFSD_ENVIRONMENT,
  captureVirtiofsdProcessIdentity,
  findForbiddenVirtiofsdOption,
  verifyVirtiofsdSandbox,
} from './virtiofsd-sandbox';
import { waitForWorker } from './virtiofsd-sandbox-worker';
import { buildVirtiofsdArgs as buildLaunchArgs, launchVirtiofsd } from './virtiofsd-launch';
import { stageVirtiofsdMount } from './virtiofsd-mount-staging';

const workspace = {
  tag: 'workspace',
  source: '/host/workspace',
  target: '/workspace',
  mode: 'rw' as const,
};
const cache = {
  tag: 'cache',
  source: '/host/cache',
  target: '/host/cache',
  mode: 'ro' as const,
};
const STAGED_ROOT = '/run/awf-shares/run/0-workspace';
const WORKSPACE_IDENTITY = { uid: 1001, gid: 121 };
const SQUASH_ARGS = [
  '--translate-uid=squash-guest:0:1001:4294967295',
  '--translate-gid=squash-guest:0:121:4294967295',
];

function processMock(pid: number): ExecaChildProcess<string> {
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

function dependencies(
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

function manager(
  deps: VirtiofsdDependencies,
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

const enforcement = {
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

describe('VirtiofsdManager', () => {
  it('preserves root only for the exact trusted transcript source, never an untrusted tag alone', async () => {
    const transcript = {
      tag: 'enclave-session-state', source: '/trusted/invocation/session-state',
      target: '/session-state', mode: 'rw' as const,
    };
    for (const [trustedSource, exported] of [
      [undefined, transcript],
      [transcript.source, { ...transcript, source: '/untrusted/session-state' }],
      [transcript.source, workspace],
      [transcript.source, transcript],
    ] as const) {
      const deps = dependencies();
      const instance = manager(deps, undefined, trustedSource);
      await instance.start([exported]);
      const args = (deps.launch as jest.Mock).mock.calls[0][1] as string[];
      expect(args.filter(arg => arg.startsWith('--translate-'))).toEqual(
        trustedSource === exported.source ? [
          '--translate-uid=guest:0:0:1', '--translate-gid=guest:0:0:1',
          '--translate-uid=squash-guest:1:1001:4294967294',
          '--translate-gid=squash-guest:1:121:4294967294',
        ] : SQUASH_ARGS,
      );
      await instance.stop();
    }
    expect(() => buildVirtiofsdArgs(workspace, '/run/test.sock', workspace.source, {
      workspaceIdentity: WORKSPACE_IDENTITY, preserveTranscriptRoot: true,
    })).toThrow(/restricted/);
  });

  it('verifies bounded enclave storage before launching any daemon', async () => {
    const deps = dependencies();
    const boundedManager = manager(deps);

    await expect(boundedManager.start([workspace], undefined, 2048)).resolves.toHaveLength(1);
    expect(deps.assertWritableStorageBound).toHaveBeenCalledWith([workspace], 2048);
    await boundedManager.stop();

    const rejected = dependencies({
      assertWritableStorageBound: jest.fn().mockRejectedValue(new Error('Unverifiable bounded storage')),
    });
    await expect(manager(rejected).start([workspace], undefined, 2048))
      .rejects.toThrow('Unverifiable bounded storage');
    expect(rejected.launch).not.toHaveBeenCalled();
  });

  it('does not provision or verify bounded storage for primary-agent exports', async () => {
    const deps = dependencies();
    const primary = manager(deps);
    await primary.start([workspace]);
    expect(deps.assertWritableStorageBound).not.toHaveBeenCalled();
    await primary.stop();
  });

  it('uses explicit sandbox, seccomp, cache, and inode policy', () => {
    expect(buildVirtiofsdArgs(cache, '/run/awf/cache.sock', '/run/awf-ro/cache', {
      workspaceIdentity: WORKSPACE_IDENTITY,
    })).toEqual([
      '--socket-path=/run/awf/cache.sock',
      '--shared-dir=/run/awf-ro/cache',
      '--sandbox=namespace',
      '--seccomp=kill',
      '--cache=auto',
      '--inode-file-handles=never',
      ...SQUASH_ARGS,
    ]);
  });

  it('squashes every guest uid/gid, including root, to the workspace identity', () => {
    for (const directoryExport of [workspace, cache]) {
      const args = buildVirtiofsdArgs(directoryExport, '/run/awf/x.sock', '/run/awf/x', {
        workspaceIdentity: WORKSPACE_IDENTITY,
      });
      expect(args).toEqual(expect.arrayContaining(SQUASH_ARGS));
      expect(args.filter((arg) => arg.startsWith('--translate-'))).toEqual(SQUASH_ARGS);
    }
  });

  it.each([
    ['root uid', { uid: 0, gid: 121 }],
    ['root gid', { uid: 1001, gid: 0 }],
    ['unresolved uid', { uid: undefined, gid: 121 }],
    ['unresolved gid', { uid: 1001, gid: Number.NaN }],
    ['negative uid', { uid: -1, gid: 121 }],
    ['non-integer gid', { uid: 1001, gid: 1.5 }],
    ['out-of-range uid', { uid: 4294967295, gid: 121 }],
  ])('fails closed for a %s workspace identity', (_label, workspaceIdentity) => {
    expect(() => buildVirtiofsdArgs(workspace, '/run/awf/x.sock', '/run/awf/x', {
      workspaceIdentity: workspaceIdentity as { uid: number; gid: number },
    })).toThrow(/non-root workspace (uid|gid)/);
  });

  it('never passes options that enable guest-controlled extended attributes', () => {
    for (const announceSubmounts of [false, true]) {
      for (const directoryExport of [workspace, cache]) {
        const args = buildVirtiofsdArgs(directoryExport, '/run/awf/x.sock', '/run/awf/x', {
          workspaceIdentity: WORKSPACE_IDENTITY,
          announceSubmounts,
        });
        for (const arg of args) {
          expect(arg.split('=', 1)[0]).not.toMatch(
            /^(--xattr|--xattrmap|--posix-acl|--security-label|-o)$/,
          );
        }
        expect(findForbiddenVirtiofsdOption(args)).toBeUndefined();
      }
    }
    for (const option of ['--xattr', '--xattrmap=:map::user.:', '--posix-acl', '--security-label', '-o']) {
      expect(findForbiddenVirtiofsdOption(['--seccomp=kill', option])).toBe(option.split('=', 1)[0]);
    }
    expect(findForbiddenVirtiofsdOption(['-oxattr'])).toBe('-o');
    expect(findForbiddenVirtiofsdOption(['-oxattr,posix_acl'])).toBe('-o');
  });

  it('refuses to launch when the workspace identity is root', async () => {
    const deps = dependencies();
    const rootManager = new VirtiofsdManager(
      '/opt/virtiofsd',
      '/run/awf/run',
      '/run/awf-shares/run',
      { uid: 1000, gid: 1000 },
      { uid: 0, gid: 0 },
      {
        cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
        assign: jest.fn().mockResolvedValue(undefined),
      },
      { mount: '/usr/bin/mount', umount: '/usr/bin/umount' },
      deps,
    );
    await expect(rootManager.start([workspace])).rejects.toThrow(/non-root workspace uid/);
    expect(deps.launch).not.toHaveBeenCalled();
  });

  it('starts one daemon per export, assigns the shared cgroup, and cleans residue', async () => {
    const deps = dependencies();
    const cgroup = {
      cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
      assign: jest.fn().mockResolvedValue(undefined),
    } as unknown as CloudHypervisorCgroup;
    const cleanupRecord = {
      prepareProcess: jest.fn().mockResolvedValue(undefined),
      captureProcess: jest.fn().mockResolvedValue(undefined),
    } as unknown as CloudHypervisorCleanupHandle;
    const manager = new VirtiofsdManager(
      '/opt/virtiofsd',
      '/run/awf/run',
      '/run/awf-shares/run',
      { uid: 1000, gid: 1000 },
      WORKSPACE_IDENTITY,
      cgroup,
      { mount: '/usr/bin/mount', umount: '/usr/bin/umount' },
      deps,
      cleanupRecord,
    );
    const devices = await manager.start([workspace, cache]);
    expect(devices.map((device) => device.socketPath)).toEqual([
      '/run/awf/run/virtiofs-0.sock',
      '/run/awf/run/virtiofs-1.sock',
    ]);
    expect(deps.launch).toHaveBeenCalledTimes(2);
    expect(deps.launch).toHaveBeenCalledWith(
      '/opt/virtiofsd',
      expect.arrayContaining(['--sandbox=namespace', '--seccomp=kill', ...SQUASH_ARGS]),
      {
        reject: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: VIRTIOFSD_ENVIRONMENT,
        extendEnv: false,
      },
    );
    expect(cgroup.assign).toHaveBeenNthCalledWith(1, 100);
    expect(cgroup.assign).toHaveBeenNthCalledWith(2, 1100);
    expect(cgroup.assign).toHaveBeenNthCalledWith(3, 101);
    expect(cgroup.assign).toHaveBeenNthCalledWith(4, 1101);
    expect(cleanupRecord.prepareProcess).toHaveBeenCalledWith(
      'virtiofsd-0', '/opt/virtiofsd', '/run/awf/run/virtiofs-0.sock', '/host/workspace',
    );
    expect(cleanupRecord.prepareProcess).toHaveBeenCalledWith(
      'virtiofsd-0-worker', '/opt/virtiofsd', '/run/awf/run/virtiofs-0.sock', '/host/workspace',
    );
    expect(cleanupRecord.captureProcess).toHaveBeenCalledWith('virtiofsd-0', 100);
    expect(cleanupRecord.captureProcess).toHaveBeenCalledWith('virtiofsd-0-worker', 1100);
    expect(deps.chown).toHaveBeenCalledWith('/run/awf/run/virtiofs-0.sock', 1000, 1000);
    expect(deps.writeFile).toHaveBeenCalledWith(
      '/run/awf/run/virtiofs-0-confinement.json',
      expect.stringContaining('"verified": true'),
      { mode: 0o600 },
    );
    expect(deps.runTool).toHaveBeenCalledWith('/usr/bin/mount', [
      '--bind', '/host/cache', '/run/awf-shares/run/1-cache',
    ]);
    expect(deps.runTool).toHaveBeenCalledWith('/usr/bin/mount', [
      '-o', 'remount,bind,ro,nosuid,nodev', '/run/awf-shares/run/1-cache',
    ]);
    const launched = (deps.launch as jest.Mock).mock.results[0].value as ExecaChildProcess<string>;
    launched.stdout?.emit('data', 'virtiofsd stdout');
    launched.stderr?.emit('data', 'virtiofsd stderr');

    await manager.stop();
    expect(deps.writeFile).toHaveBeenCalledTimes(4);
    expect(deps.rm).toHaveBeenCalledWith('/run/awf/run/virtiofs-0.sock', { force: true });
    expect(deps.runTool).toHaveBeenCalledWith(
      '/usr/bin/umount',
      ['/run/awf-shares/run/1-cache'],
    );
  });

  it('fails closed and reaps a partial start when the socket is unavailable', async () => {
    const exited = processMock(200);
    Object.assign(exited, { exitCode: 1 });
    const deps = dependencies({ launch: jest.fn().mockReturnValue(exited) });
    const manager = new VirtiofsdManager(
      '/opt/virtiofsd',
      '/run/awf/run',
      '/run/awf-shares/run',
      { uid: 1000, gid: 1000 },
      WORKSPACE_IDENTITY,
      {
        cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
        assign: jest.fn().mockResolvedValue(undefined),
      },
      { mount: '/usr/bin/mount', umount: '/usr/bin/umount' },
      deps,
    );
    await expect(manager.start([workspace])).rejects.toThrow(/exited before socket readiness/);
    expect(deps.rm).toHaveBeenCalledWith('/run/awf/run/virtiofs-0.sock', { force: true });
  });

  it('fails closed, records evidence, and withholds the socket when the sandbox is unsafe', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath.endsWith('/environ')) return 'PATH=/usr/bin\0SECRET_TOKEN=exposed\0';
      return readFile(filePath, encoding);
    });
    const started = manager(deps);

    await expect(started.start([workspace])).rejects.toThrow(
      /inherited unexpected environment variables/,
    );
    expect(deps.chown).not.toHaveBeenCalled();
    expect(deps.writeFile).toHaveBeenCalledWith(
      '/run/awf/run/virtiofs-0-confinement.json',
      expect.stringContaining('"verified": false'),
      { mode: 0o600 },
    );
    expect(started.getDiagnosticDevices()).toEqual([
      expect.objectContaining({
        evidencePath: '/run/awf/run/virtiofs-0-confinement.json',
      }),
    ]);
    expect(deps.rm).toHaveBeenCalledWith('/run/awf/run/virtiofs-0.sock', { force: true });
  });

  it.each([
    { pid: 100, phase: 'parent-proc-evidence', parentRecorded: false },
    { pid: 1100, phase: 'worker-discovery', parentRecorded: false },
  ])('retains identities and the failing role when PID $pid disappears', async ({
    pid, phase, parentRecorded,
  }) => {
    const deps = dependencies();
    const readFile = deps.readFile;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath === `/proc/${pid}/status`) {
        throw Object.assign(new Error(`missing ${filePath}`), { code: 'ENOENT' });
      }
      return readFile(filePath, encoding);
    });
    await expect(manager(deps).start([workspace])).rejects.toThrow(/missing/);
    const write = (deps.writeFile as jest.Mock).mock.calls.find(
      ([file]: [string]) => file.endsWith('-confinement.json'),
    );
    const evidence = JSON.parse(write[1]);
    expect(evidence).toMatchObject({
      verified: false,
      phase,
      parentIdentity: { pid: 100, startTime: '1000', executable: '/opt/virtiofsd' },
      workerIdentity: { pid: 1100, startTime: '11000', executable: '/opt/virtiofsd' },
      worker: null,
    });
    expect(evidence.parent !== null).toBe(parentRecorded);
    expect(deps.chown).not.toHaveBeenCalled();
  });

  it.each([false, true])('records whether the parent exited during cleanup (%s)', async (duringCleanup) => {
    const deps = dependencies();
    const started = manager(deps);
    await started.start([workspace]);
    const child = (deps.launch as jest.Mock).mock.results[0].value as ExecaChildProcess<string>;
    if (duringCleanup) {
      (child.kill as jest.Mock).mockImplementation(() => {
        Object.assign(child, { signalCode: 'SIGTERM' });
        child.emit('exit', null, 'SIGTERM');
        return true;
      });
    } else {
      Object.assign(child, { exitCode: 1 });
      child.emit('exit', 1, null);
    }
    await started.stop();
    const write = (deps.writeFile as jest.Mock).mock.calls.find(
      ([file]: [string]) => file.endsWith('virtiofs-0.log'),
    );
    const diagnostic = JSON.parse(write[1].toString().split('\n')[0]);
    expect(diagnostic).toMatchObject({
      parentPid: 100,
      exportTag: 'workspace',
      exit: {
        code: duringCleanup ? null : 1,
        signal: duringCleanup ? 'SIGTERM' : null,
        cleanupStarted: duringCleanup,
        elapsedMs: expect.any(Number),
      },
    });
  });

  it('rejects a sandbox worker outside the assigned cgroup', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath.endsWith('/cgroup')) return '0::/system.slice\n';
      return readFile(filePath, encoding);
    });

    await expect(manager(deps).start([workspace])).rejects.toThrow(
      /worker is not in its expected cgroup|parent is not in its expected cgroup/,
    );
  });

  it('records the first sandbox-policy failure before checking environment or cgroup', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      const contents = await readFile(filePath, encoding);
      if (filePath === '/proc/100/status') {
        return contents.replace('Uid:\t0\t0\t0\t0', 'Uid:\t1000\t1000\t1000\t1000');
      }
      if (filePath.endsWith('/environ')) return 'PATH=/unexpected\0';
      if (filePath.endsWith('/cgroup')) return '0::/unexpected\n';
      return contents;
    });

    await expect(manager(deps).start([workspace])).rejects.toThrow(
      /parent uid\/gid differs/,
    );
    const write = jest.mocked(deps.writeFile).mock.calls.find(
      ([name]) => name.endsWith('-confinement.json'),
    );
    expect(JSON.parse(write![1].toString())).toMatchObject({
      verified: false,
      phase: 'sandbox-policy',
      error: 'virtiofsd parent uid/gid differs from the reviewed namespace-sandbox identity',
      parent: { pid: 100 },
      worker: { pid: 1100 },
      workerIdentity: { pid: 1100, startTime: '11000', executable: '/opt/virtiofsd' },
      namespaces: null,
      root: null,
    });
    expect(deps.chown).not.toHaveBeenCalled();
  });

    it('waits for the discovered worker to finish dropping capabilities before exposing its socket', async () => {
      const deps = dependencies();
      const readFile = deps.readFile;
      let statusReads = 0;
      deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
        const contents = await readFile(filePath, encoding);
        if (filePath === '/proc/1100/status' && ++statusReads === 1) {
          return contents.replace(/Cap(?:Prm|Eff|Bnd):\t[0-9a-f]+/g,
            match => `${match.split(':')[0]}:\t000001ffffffffff`);
        }
        return contents;
      });
      deps.chown = jest.fn(async () => { expect(statusReads).toBeGreaterThanOrEqual(2); });
      await manager(deps).start([workspace]);
      expect(deps.sleep).toHaveBeenCalledWith(50);
      expect(deps.chown).toHaveBeenCalledTimes(1);
      const writes = jest.mocked(deps.writeFile).mock.calls;
      const evidence = writes.find(([name]) => name.endsWith('-confinement.json'));
      expect(JSON.parse(evidence![1].toString())).toMatchObject({
        verified: true, worker: { capabilities: { CapBnd: '0000000000000000' } },
      });
    });

    it('rejects a worker whose identity changes while its sandbox policy is becoming ready', async () => {
      const deps = dependencies();
      const readFile = deps.readFile;
      let waiting = false;
      deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
        const contents = await readFile(filePath, encoding);
        if (filePath === '/proc/1100/status') {
          return contents.replace('CapEff:\t00000000880000db', 'CapEff:\t000001ffffffffff');
        }
        if (waiting && filePath === '/proc/1100/stat') return contents.replace('11000', '11001');
        return contents;
      });
      deps.sleep = jest.fn(async () => { waiting = true; });
      await expect(manager(deps).start([workspace])).rejects.toThrow(/worker process identity changed/);
      expect(deps.chown).not.toHaveBeenCalled();
    });

    it('bounds sandbox readiness polling and rejects a worker that never drops capabilities', async () => {
      const deps = dependencies();
      const readFile = deps.readFile;
      deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
        const contents = await readFile(filePath, encoding);
        return filePath === '/proc/1100/status'
          ? contents.replace(/Cap(?:Prm|Eff|Bnd):\t[0-9a-f]+/g,
            match => `${match.split(':')[0]}:\t000001ffffffffff`)
          : contents;
      });
      await expect(manager(deps).start([workspace])).rejects.toThrow(/worker capabilities differ/);
      expect(deps.sleep).toHaveBeenCalledTimes(100);
      expect(deps.chown).not.toHaveBeenCalled();
    });

    it.each(['ENOENT', 'ESRCH'])(
      'rediscovers the sandbox worker when the transient setup child exits during evidence capture (%s)',
      async code => {
        const deps = dependencies();
        const readFile = deps.readFile;
        let discovery = 0;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          if (filePath.endsWith('/children')) return ++discovery === 1 ? '1099' : '1100';
          if (filePath === '/proc/1099/environ') {
            throw Object.assign(new Error('setup child exited'), { code });
          }
          return readFile(filePath, encoding);
        });
        await expect(manager(deps).start([workspace])).resolves.toHaveLength(1);
        expect(deps.sleep).toHaveBeenCalledWith(50);
        const evidence = jest.mocked(deps.writeFile).mock.calls.find(
          ([name]) => name.endsWith('-confinement.json'),
        );
        expect(JSON.parse(evidence![1].toString())).toMatchObject({
          verified: true, workerIdentity: { pid: 1100 },
        });
      },
    );

    it('waits for both parent and worker capability drops before collecting final evidence', async () => {
      const deps = dependencies();
      const readFile = deps.readFile;
      let parentStatusReads = 0;
      deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
        const contents = await readFile(filePath, encoding);
        return filePath === '/proc/100/status' && ++parentStatusReads === 1
          ? contents.replace('CapEff:\t0000000000000000', 'CapEff:\t000001ffffffffff')
          : contents;
      });
      await expect(manager(deps).start([workspace])).resolves.toHaveLength(1);
      expect(deps.sleep).toHaveBeenCalledWith(50);
    });

  it('rejects malformed and unsafe process identities', async () => {
    const deps = dependencies();
    await expect(captureVirtiofsdProcessIdentity(1, deps)).rejects.toThrow(/invalid PID/);

    deps.readFile = jest.fn().mockResolvedValue('100 malformed');
    await expect(captureVirtiofsdProcessIdentity(100, deps)).rejects.toThrow(
      /malformed \/proc stat data/,
    );

    deps.readFile = jest.fn().mockResolvedValue('100 (virtiofsd) S');
    await expect(captureVirtiofsdProcessIdentity(100, deps)).rejects.toThrow(
      /no valid process start time/,
    );
  });

  it.each([
    {
      name: 'parent capabilities',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/100/status'
            ? contents.replace('CapEff:\t0000000000000000', 'CapEff:\t0000000000000001')
            : contents;
        });
      },
      error: /parent CapEff is not empty/,
    },
    {
      name: 'worker capabilities',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/1100/status'
            ? contents.split('00000000880000db').join('0000000000000000')
            : contents;
        });
      },
      error: /worker capabilities differ/,
    },
    {
      name: 'worker inheritable capabilities',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/1100/status'
            ? contents.replace('CapInh:\t0000000000000000', 'CapInh:\t0000000000000001')
            : contents;
        });
      },
      error: /worker capabilities differ/,
    },
    {
      name: 'worker bounding capabilities',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/1100/status'
            ? contents.replace('CapBnd:\t0000000000000000', 'CapBnd:\t00000000880000db')
            : contents;
        });
      },
      error: /bounding capability set is not empty/,
    },
    {
      name: 'worker NoNewPrivs',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/1100/status'
            ? contents.replace('NoNewPrivs:\t1', 'NoNewPrivs:\t0')
            : contents;
        });
      },
      error: /missing NoNewPrivs/,
    },
    {
      name: 'worker uid',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/1100/status'
            ? contents.replace('Uid:\t0\t0\t0\t0', 'Uid:\t1000\t1000\t1000\t1000')
            : contents;
        });
      },
      error: /worker uid\/gid differs/,
    },
    {
      name: 'mount namespace',
      mutate: (deps: VirtiofsdDependencies) => {
        const readlink = deps.readlink;
        deps.readlink = jest.fn(async (filePath: string) => (
          filePath === '/proc/1100/ns/mnt' ? 'mnt:[1]' : readlink(filePath)
        ));
      },
      error: /did not isolate its mnt namespace/,
    },
    {
      name: 'pivoted root',
      mutate: (deps: VirtiofsdDependencies) => {
        deps.statIdentity = jest.fn(async (filePath: string) => (
          filePath === '/proc/1100/root' ? { dev: 8, ino: 43 } : { dev: 8, ino: 42 }
        ));
      },
      error: /root is not its declared export/,
    },
    {
      name: 'trusted executable',
      mutate: (deps: VirtiofsdDependencies) => {
        const readlink = deps.readlink;
        deps.readlink = jest.fn(async (filePath: string) => (
          filePath === '/proc/100/exe' ? '/tmp/substituted' : readlink(filePath)
        ));
      },
      error: /parent executable differs from the trusted binary/,
    },
    {
      name: 'launch arguments',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/100/cmdline'
            ? contents.replace('--sandbox=namespace', '--sandbox=none')
            : contents;
        });
      },
      error: /command line does not match/,
    },
    {
      name: 'uid translation',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/100/cmdline'
            ? contents.replace(SQUASH_ARGS[0], '--translate-uid=squash-guest:0:0:4294967295')
            : contents;
        });
      },
      error: /command line does not match/,
    },
    {
      name: 'gid translation',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/100/cmdline'
            ? contents.replace(`${SQUASH_ARGS[1]}\0`, '')
            : contents;
        });
      },
      error: /command line does not match/,
    },
    {
      name: 'xattr policy',
      mutate: (deps: VirtiofsdDependencies) => {
        const readFile = deps.readFile;
        deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
          const contents = await readFile(filePath, encoding);
          return filePath === '/proc/100/cmdline' ? `${contents}--xattr\0` : contents;
        });
      },
      error: /enables guest-controlled xattrs via --xattr/,
    },
  ])('fails closed when $name verification fails', async ({ mutate, error }) => {
    const deps = dependencies();
    mutate(deps);
    await expect(manager(deps).start([workspace])).rejects.toThrow(error);
    expect(deps.chown).not.toHaveBeenCalled();
    expect(deps.rm).toHaveBeenCalledWith('/run/awf/run/virtiofs-0.sock', { force: true });
  });

  it('rejects a cgroup path outside the unified hierarchy', async () => {
    const deps = dependencies();
    const cgroup = {
      cgroupPath: '/tmp/not-a-cgroup',
      assign: jest.fn().mockResolvedValue(undefined),
    };
    await expect(manager(deps, cgroup).start([workspace])).rejects.toThrow(
      /expected cgroup is outside cgroup v2/,
    );
  });

  it('rejects a parent identity that changes during verification', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    let parentStatReads = 0;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      const contents = await readFile(filePath, encoding);
      if (filePath !== '/proc/100/stat' || ++parentStatReads < 3) return contents;
      return contents.replace(/\d+$/, '999999');
    });
    await expect(manager(deps).start([workspace])).rejects.toThrow(
      /parent process identity changed/,
    );
  });

  it('ignores invalid and exited child candidates while discovering the sandbox worker', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath.endsWith('/children')) return '0 1 999 1100';
      if (filePath === '/proc/999/comm') {
        throw Object.assign(new Error('exited'), { code: 'ENOENT' });
      }
      return readFile(filePath, encoding);
    });
    await expect(manager(deps).start([workspace])).resolves.toHaveLength(1);
  });

  it('ignores a child candidate that is not virtiofsd', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath.endsWith('/children')) return '1099 1100';
      if (filePath === '/proc/1099/comm') return 'other-process\n';
      return readFile(filePath, encoding);
    });

    await expect(manager(deps).start([workspace])).resolves.toHaveLength(1);
  });

  it.each(['ENOENT', 'ESRCH'])(
    'retries when a discovered sandbox worker exits before identity capture (%s)',
    async (code) => {
      const deps = dependencies();
      const readFile = deps.readFile;
      let discovery = 0;
      deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
        if (filePath.endsWith('/children')) {
          discovery += 1;
          return discovery === 1 ? '1099' : '1100';
        }
        if (filePath === '/proc/1099/comm') return 'virtiofsd\n';
        if (filePath === '/proc/1099/stat') {
          throw Object.assign(new Error('exited'), { code });
        }
        return readFile(filePath, encoding);
      });

      await expect(manager(deps).start([workspace])).resolves.toHaveLength(1);
      expect(deps.sleep).toHaveBeenCalled();
    },
  );

  it('retries with a replacement worker when cgroup assignment reports ESRCH', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    let discovery = 0;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath.endsWith('/children')) {
        discovery += 1;
        return discovery === 1 ? '1099' : '1100';
      }
      return readFile(filePath, encoding);
    });
    const cgroup = {
      cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
      assign: jest.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Object.assign(new Error('gone'), { code: 'ESRCH' }))
        .mockResolvedValue(undefined),
    };

    await expect(manager(deps, cgroup).start([workspace])).resolves.toHaveLength(1);
    expect(cgroup.assign).toHaveBeenNthCalledWith(2, 1099);
    expect(cgroup.assign).toHaveBeenNthCalledWith(3, 1100);
  });

  it('does not retry cgroup ENOENT while the candidate worker still exists', async () => {
    const deps = dependencies();
    const cgroup = {
      cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
      assign: jest.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValue(Object.assign(
          new Error('cgroup disappeared'),
          { code: 'ENOENT' },
        )),
    };

    await expect(manager(deps, cgroup).start([workspace]))
      .rejects.toThrow(/cgroup disappeared/);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it('surfaces unexpected cgroup assignment errors immediately', async () => {
    const deps = dependencies();
    const cgroup = {
      cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
      assign: jest.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Object.assign(new Error('assignment denied'), { code: 'EACCES' })),
    };

    await expect(manager(deps, cgroup).start([workspace]))
      .rejects.toThrow(/assignment denied/);
    expect(deps.sleep).not.toHaveBeenCalled();
  });

  it.each(['ENOENT', 'ESRCH'])(
    'retries cgroup ENOENT when procfs confirms the candidate exited (%s)',
    async (code) => {
      const deps = dependencies();
      const readFile = deps.readFile;
      let discovery = 0;
      let candidateStatReads = 0;
      deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
        if (filePath.endsWith('/children')) {
          discovery += 1;
          return discovery === 1 ? '1099' : '1100';
        }
        if (filePath === '/proc/1099/stat' && ++candidateStatReads === 2) {
          throw Object.assign(new Error('exited'), { code });
        }
        return readFile(filePath, encoding);
      });
      const cgroup = {
        cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
        assign: jest.fn()
          .mockResolvedValueOnce(undefined)
          .mockRejectedValueOnce(Object.assign(new Error('missing target'), { code: 'ENOENT' }))
          .mockResolvedValue(undefined),
      };

      await expect(manager(deps, cgroup).start([workspace])).resolves.toHaveLength(1);
      expect(cgroup.assign).toHaveBeenNthCalledWith(2, 1099);
      expect(cgroup.assign).toHaveBeenNthCalledWith(3, 1100);
    },
  );

  it('surfaces unexpected procfs errors while confirming cgroup ENOENT', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    let candidateStatReads = 0;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath === '/proc/1100/stat' && ++candidateStatReads === 2) {
        throw Object.assign(new Error('proc denied'), { code: 'EACCES' });
      }
      return readFile(filePath, encoding);
    });
    const cgroup = {
      cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
      assign: jest.fn()
        .mockResolvedValueOnce(undefined)
        .mockRejectedValueOnce(Object.assign(new Error('missing target'), { code: 'ENOENT' })),
    };

    await expect(manager(deps, cgroup).start([workspace])).rejects.toThrow(/proc denied/);
  });

  it.each(['ENOENT', 'ESRCH'])(
    'retries when the assigned worker exits before identity revalidation (%s)',
    async (code) => {
      const deps = dependencies();
      const readFile = deps.readFile;
      let discovery = 0;
      let candidateStatReads = 0;
      deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
        if (filePath.endsWith('/children')) {
          discovery += 1;
          return discovery === 1 ? '1099' : '1100';
        }
        if (filePath === '/proc/1099/stat' && ++candidateStatReads === 2) {
          throw Object.assign(new Error('exited'), { code });
        }
        return readFile(filePath, encoding);
      });

      await expect(manager(deps).start([workspace])).resolves.toHaveLength(1);
      expect(deps.sleep).toHaveBeenCalled();
    },
  );

  it('surfaces unexpected procfs errors during worker identity revalidation', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    let candidateStatReads = 0;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath === '/proc/1100/stat' && ++candidateStatReads === 2) {
        throw Object.assign(new Error('proc denied'), { code: 'EACCES' });
      }
      return readFile(filePath, encoding);
    });

    await expect(manager(deps).start([workspace])).rejects.toThrow(/proc denied/);
  });

  it('surfaces an unexpected procfs error while discovering the sandbox worker', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath.endsWith('/children')) return '999';
      if (filePath === '/proc/999/comm') {
        throw Object.assign(new Error('proc denied'), { code: 'EACCES' });
      }
      return readFile(filePath, encoding);
    });
    await expect(manager(deps).start([workspace])).rejects.toThrow(/proc denied/);
  });

  it('fails closed when the sandbox worker does not appear before the deadline', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => (
      filePath.endsWith('/children') ? '' : readFile(filePath, encoding)
    ));
    const now = jest.spyOn(Date, 'now')
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(6_001);
    try {
      await expect(manager(deps).start([workspace])).rejects.toThrow(
        /did not create its sandbox worker/,
      );
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    { unsafeSandbox: false, expected: /writing virtiofsd confinement evidence failed/ },
    {
      unsafeSandbox: true,
      expected: /sandbox verification failed: .*writing confinement evidence failed/,
    },
  ])('surfaces evidence write failure (unsafe=$unsafeSandbox)', async ({
    unsafeSandbox,
    expected,
  }) => {
    const deps = dependencies();
    const readFile = deps.readFile;
    if (unsafeSandbox) {
      deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => (
        filePath.endsWith('/environ')
          ? 'PATH=/usr/bin\0SECRET_TOKEN=exposed\0'
          : readFile(filePath, encoding)
      ));
    }
    const writeFile = deps.writeFile;
    deps.writeFile = jest.fn(async (filePath: string, contents, options) => {
      if (filePath.endsWith('-confinement.json')) throw new Error('disk full');
      return writeFile(filePath, contents, options);
    });
    await expect(manager(deps).start([workspace])).rejects.toThrow(expected);
  });

  it('retains failed bind cleanup so a later stop can retry it', async () => {
    let unmountAttempts = 0;
    const deps = dependencies({
      runTool: jest.fn(async (command: string) => {
        if (command.endsWith('umount') && ++unmountAttempts === 1) {
          throw new Error('busy');
        }
      }),
    });
    const manager = new VirtiofsdManager(
      '/opt/virtiofsd',
      '/run/awf/run',
      '/run/awf-shares/run',
      { uid: 1000, gid: 1000 },
      WORKSPACE_IDENTITY,
      {
        cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
        assign: jest.fn().mockResolvedValue(undefined),
      },
      { mount: '/usr/bin/mount', umount: '/usr/bin/umount' },
      deps,
    );
    await manager.start([cache]);

    await expect(manager.stop()).rejects.toThrow('busy');
    await expect(manager.stop()).resolves.toBeUndefined();
    expect(unmountAttempts).toBe(2);
  });

  it('retains a running daemon and its mounts until termination succeeds', async () => {
    const deps = dependencies();
    const started = manager(deps);
    await started.start([cache]);
    const child = (deps.launch as jest.Mock).mock.results[0].value as ExecaChildProcess<string>;
    (child.kill as jest.Mock).mockImplementationOnce(() => {
      throw new Error('termination failed');
    });
    (deps.runTool as jest.Mock).mockClear();
    (deps.writeFile as jest.Mock).mockClear();

    await expect(started.stop()).rejects.toThrow('termination failed');
    expect(child.kill).toHaveBeenCalledWith('SIGTERM', { forceKillAfterTimeout: 2000 });
    expect(deps.writeFile).not.toHaveBeenCalled();
    expect(deps.rm).not.toHaveBeenCalled();
    expect(deps.runTool).not.toHaveBeenCalled();
    expect(deps.rmdir).not.toHaveBeenCalled();

    await started.stop();
    expect(child.kill).toHaveBeenCalledTimes(2);
    expect(deps.rm).toHaveBeenCalledWith('/run/awf/run/virtiofs-0.sock', { force: true });
    expect(deps.runTool).toHaveBeenCalledWith('/usr/bin/umount', ['/run/awf-shares/run/0-cache']);
    expect(deps.rmdir).toHaveBeenLastCalledWith('/run/awf-shares/run');
  });

  it('aggregates diagnostic and socket cleanup failures and retries retained state', async () => {
    let failCleanup = true;
    const deps = dependencies({
      writeFile: jest.fn(async (filePath: string) => {
        if (failCleanup && filePath.endsWith('.log')) {
          throw new Error('diagnostic write failed');
        }
      }),
      rm: jest.fn(async () => {
        if (failCleanup) throw new Error('socket removal failed');
      }),
    });
    const started = manager(deps);
    await started.start([workspace]);

    await expect(started.stop()).rejects.toThrow(
      /virtiofsd cleanup failed: diagnostic write failed; socket removal failed/,
    );

    failCleanup = false;
    await expect(started.stop()).resolves.toBeUndefined();
    expect(deps.writeFile).toHaveBeenCalledTimes(3);
    expect(deps.rm).toHaveBeenCalledTimes(2);
  });

  it('surfaces non-ENOENT share-directory cleanup errors and retries them', async () => {
    let rmdirAttempts = 0;
    const deps = dependencies({
      rmdir: jest.fn(async (directory: string) => {
        if (directory === '/run/awf-shares/run' && ++rmdirAttempts === 1) {
          const error = new Error('share directory busy') as NodeJS.ErrnoException;
          error.code = 'EBUSY';
          throw error;
        }
      }),
    });
    const started = manager(deps);
    await started.start([workspace]);

    await expect(started.stop()).rejects.toThrow(/share directory busy/);
    await expect(started.stop()).resolves.toBeUndefined();
    expect(rmdirAttempts).toBe(2);
  });

});

describe('VirtiofsdManager host mount-tree enforcement', () => {
  it('fails closed when a plan names an export that does not exist', async () => {
    const deps = dependencies();
    const started = manager(deps);
    // A renamed or mistyped tag must not silently downgrade an export to
    // unrestricted read-write.
    await expect(
      started.start([workspace, cache], { plans: [{ tag: 'other', writableOverlays: [] }] }),
    ).rejects.toThrow(/unknown export tags: other/);
    expect(deps.launch).not.toHaveBeenCalled();
    expect(deps.runTool).not.toHaveBeenCalled();
  });

  it('leaves unplanned exports on the legacy path when other exports are planned', async () => {
    const deps = dependencies({
      readMountInfo: jest
        .fn()
        .mockResolvedValue(`30 29 0:42 / ${STAGED_ROOT} ro,nosuid,nodev - ext4 /dev/root ro`),
    });
    const started = manager(deps);
    await started.start([workspace, cache], { plans: [{ tag: 'workspace', writableOverlays: [] }] });
    const [, workspaceArgs] = (deps.launch as jest.Mock).mock.calls[0];
    expect(workspaceArgs).toContain('--announce-submounts');
    const [, cacheArgs] = (deps.launch as jest.Mock).mock.calls[1];
    expect(cacheArgs).toEqual([
      '--socket-path=/run/awf/run/virtiofs-1.sock',
      '--shared-dir=/run/awf-shares/run/1-cache',
      '--sandbox=namespace',
      '--seccomp=kill',
      '--cache=auto',
      '--inode-file-handles=never',
      ...SQUASH_ARGS,
    ]);
    expect(cacheArgs).not.toContain('--announce-submounts');
    expect(deps.runTool).toHaveBeenCalledWith('/usr/bin/mount', [
      '--bind', '/host/cache', '/run/awf-shares/run/1-cache',
    ]);
  });

  it('leaves behaviour untouched when no enforcement is supplied', async () => {
    const deps = dependencies();
    const started = manager(deps);
    await started.start([workspace, cache]);
    expect(deps.captureTool).not.toHaveBeenCalled();
    const [, workspaceArgs] = (deps.launch as jest.Mock).mock.calls[0];
    expect(workspaceArgs).toEqual([
      '--socket-path=/run/awf/run/virtiofs-0.sock',
      '--shared-dir=/host/workspace',
      '--sandbox=namespace',
      '--seccomp=kill',
      '--cache=auto',
      '--inode-file-handles=never',
      ...SQUASH_ARGS,
    ]);
    expect(deps.runTool).toHaveBeenCalledWith('/usr/bin/mount', [
      '--bind', '/host/cache', '/run/awf-shares/run/1-cache',
    ]);
    expect(deps.runTool).not.toHaveBeenCalledWith(
      '/usr/bin/mount',
      expect.arrayContaining(['--rbind']),
    );
  });

  it('serves a staged tree and announces submounts for a planned export', async () => {
    const deps = dependencies();
    const started = manager(deps);
    const devices = await started.start([workspace], enforcement);
    expect(devices).toHaveLength(1);
    const [binary, args] = (deps.launch as jest.Mock).mock.calls[0];
    expect(binary).toBe('/opt/virtiofsd');
    expect(args).toEqual([
      '--socket-path=/run/awf/run/virtiofs-0.sock',
      `--shared-dir=${STAGED_ROOT}`,
      '--sandbox=namespace',
      '--seccomp=kill',
      '--cache=auto',
      '--inode-file-handles=never',
      ...SQUASH_ARGS,
      '--announce-submounts',
    ]);
    expect((deps.runTool as jest.Mock).mock.calls).toEqual([
      ['/usr/bin/mount', ['--rbind', '/host/workspace', STAGED_ROOT]],
      ['/usr/bin/mount', ['--make-rprivate', STAGED_ROOT]],
      ['/usr/bin/mount', ['-o', 'remount,bind,ro,nosuid,nodev', STAGED_ROOT]],
      ['/usr/bin/mount', ['--bind', '/host/workspace/out', `${STAGED_ROOT}/out`]],
      ['/usr/bin/mount', ['--make-rprivate', `${STAGED_ROOT}/out`]],
      ['/usr/bin/mount', ['-o', 'remount,bind,rw,nosuid,nodev', `${STAGED_ROOT}/out`]],
    ]);
    expect(deps.mkdir).toHaveBeenCalledWith(STAGED_ROOT, { recursive: true, mode: 0o700 });
  });

  it('tears the staged tree down deepest-first on stop', async () => {
    const deps = dependencies();
    const started = manager(deps);
    await started.start([workspace], enforcement);
    (deps.runTool as jest.Mock).mockClear();
    await started.stop();
    expect((deps.runTool as jest.Mock).mock.calls).toEqual([
      ['/usr/bin/umount', [`${STAGED_ROOT}/out`]],
      ['/usr/bin/umount', ['-R', STAGED_ROOT]],
    ]);
    expect(deps.rmdir).toHaveBeenCalledWith(STAGED_ROOT);
  });

  it('retries a transient busy staged-root unmount after daemon termination', async () => {
    let rootUnmountAttempts = 0;
    const deps = dependencies({
      runTool: jest.fn(async (command: string, args: readonly string[]) => {
        if (command.endsWith('umount') && args[0] === '-R' &&
          ++rootUnmountAttempts === 1) {
          throw new Error(`${STAGED_ROOT}: target is busy`);
        }
      }),
    });
    const started = manager(deps);
    await started.start([workspace], enforcement);

    await expect(started.stop()).resolves.toBeUndefined();
    expect(rootUnmountAttempts).toBe(2);
    expect(deps.sleep).toHaveBeenCalledWith(25);
    expect(deps.rmdir).toHaveBeenCalledWith(STAGED_ROOT);
  });

  it('fails closed and retains a persistently busy staged mount for a later stop', async () => {
    let rootUnmountAttempts = 0;
    let busy = true;
    const deps = dependencies({
      runTool: jest.fn(async (command: string, args: readonly string[]) => {
        if (command.endsWith('umount') && args[0] === '-R') {
          rootUnmountAttempts += 1;
          if (busy) throw new Error(`${STAGED_ROOT}: target is busy`);
        }
      }),
    });
    const started = manager(deps);
    await started.start([workspace], enforcement);

    await expect(started.stop()).rejects.toThrow(/target is busy/);
    expect(rootUnmountAttempts).toBe(5);
    expect(deps.sleep).toHaveBeenCalledTimes(4);
    expect(deps.rmdir).not.toHaveBeenCalledWith(STAGED_ROOT);

    busy = false;
    await expect(started.stop()).resolves.toBeUndefined();
    expect(rootUnmountAttempts).toBe(6);
    expect(deps.rmdir).toHaveBeenCalledWith(STAGED_ROOT);
  });

  it('unmounts the staged tree when the daemon fails to start', async () => {
    const exited = processMock(300);
    Object.assign(exited, { exitCode: 1 });
    const deps = dependencies({ launch: jest.fn().mockReturnValue(exited) });
    const started = manager(deps);
    await expect(started.start([workspace], enforcement)).rejects.toThrow(
      /exited before socket readiness/,
    );
    expect(deps.runTool).toHaveBeenCalledWith('/usr/bin/umount', [`${STAGED_ROOT}/out`]);
    expect(deps.runTool).toHaveBeenCalledWith('/usr/bin/umount', ['-R', STAGED_ROOT]);
  });

  it('keeps a staged tree that could not be unmounted during a failed start', async () => {
    let unmountAttempts = 0;
    const deps = dependencies({
      runTool: jest.fn(async (command: string, args: readonly string[]) => {
        if (command.endsWith('umount')) {
          unmountAttempts += 1;
          // Fails during rollback, during start()'s own cleanup, and once more
          // during the first explicit stop().
          if (unmountAttempts <= 3) throw new Error('busy');
          return;
        }
        if (args[0] === '--make-rprivate') throw new Error('propagation change failed');
      }),
    });
    const started = manager(deps);
    await expect(started.start([workspace], enforcement)).rejects.toThrow(
      /propagation change failed; staged mount cleanup failed: busy/,
    );
    await expect(started.stop()).rejects.toThrow('busy');
    await expect(started.stop()).resolves.toBeUndefined();
    expect(unmountAttempts).toBe(4);
    expect(deps.rmdir).toHaveBeenCalledWith(STAGED_ROOT);
  });

  it('refuses writable overlays for an export that is already read-only', async () => {
    const deps = dependencies();
    const started = manager(deps);
    await expect(
      started.start([cache], {
        plans: [
          {
            tag: 'cache',
            writableOverlays: [
              { source: '/host/cache/out', destination: '/host/cache/out', kind: 'directory' },
            ],
          },
        ],
      }),
    ).rejects.toThrow(/cannot receive writable overlays/);
    expect(deps.launch).not.toHaveBeenCalled();
  });
});

describe('virtiofsd mount staging', () => {
  it.each([
    { failRemount: false, failRollback: false },
    { failRemount: false, failRollback: true },
    { failRemount: true, failRollback: false },
    { failRemount: true, failRollback: true },
  ])('preserves the setup error and rolls back a read-only bind ($failRemount, $failRollback)', async ({
    failRemount, failRollback,
  }) => {
    const setupError = new Error('mount setup failed');
    const rootPath = '/run/awf-shares/run/0-cache';
    const deps = dependencies({
      runTool: jest.fn(async (command: string, args: readonly string[]) => {
        if (command === '/usr/bin/umount') {
          if (failRollback) throw new Error('unmount failed');
        } else if (args[0] === (failRemount ? '-o' : '--bind')) {
          throw setupError;
        }
      }),
      rmdir: failRollback
        ? jest.fn().mockRejectedValue(new Error('rmdir failed'))
        : jest.fn().mockResolvedValue(undefined),
    });
    const orphanedMountTrees: Parameters<typeof stageVirtiofsdMount>[0]['orphanedMountTrees'] = [];

    await expect(stageVirtiofsdMount({
      directoryExport: cache,
      rootPath,
      tools: { mount: '/usr/bin/mount', umount: '/usr/bin/umount' },
      dependencies: deps,
      orphanedMountTrees,
    })).rejects.toBe(setupError);

    expect(deps.mkdir).toHaveBeenCalledWith(rootPath, { recursive: true, mode: 0o700 });
    expect(deps.runTool).toHaveBeenCalledTimes(failRemount ? 3 : 1);
    if (failRemount) {
      expect(deps.runTool).toHaveBeenLastCalledWith('/usr/bin/umount', [rootPath]);
    }
    expect(deps.rmdir).toHaveBeenCalledWith(rootPath);
    expect(orphanedMountTrees).toEqual([]);
    expect(deps.launch).not.toHaveBeenCalled();
  });
});

describe('verifyVirtiofsdSandbox', () => {
  it.each([false, true])('reports parent verification failure (write fails: %s)', async writeFails => {
    const deps = dependencies();
    jest.mocked(deps.readFile).mockRejectedValueOnce(new Error('parent gone'));
    if (writeFails) jest.mocked(deps.writeFile).mockRejectedValueOnce('disk full');
    const assignToCgroup = jest.fn();
    const evidencePath = '/run/awf/run/confinement.json';

    await expect(verifyVirtiofsdSandbox({
      exportTag: workspace.tag,
      parentIdentity: { pid: 100, startTime: '1000', executable: '/opt/virtiofsd', commandLine: [] },
      expectedExecutable: '/opt/virtiofsd',
      socketPath: '/run/awf/run/virtiofs.sock',
      sharedDirectory: workspace.source,
      requiredArguments: [],
      cgroupPath: '/sys/fs/cgroup/awf-cloud-hypervisor/test',
      evidencePath,
      assignToCgroup,
    }, deps)).rejects.toThrow(new Error(
      'virtiofsd sandbox verification failed: parent gone' +
      (writeFails ? '; writing confinement evidence failed: disk full' : ''),
    ));

    expect(assignToCgroup).not.toHaveBeenCalled();
    expect(deps.writeFile).toHaveBeenCalledTimes(1);
    expect(deps.writeFile).toHaveBeenCalledWith(evidencePath, expect.any(String), { mode: 0o600 });
    expect(JSON.parse(jest.mocked(deps.writeFile).mock.calls[0][1].toString())).toMatchObject({
      verified: false, phase: 'parent-identity', error: 'parent gone', workerIdentity: null,
    });
  });
});

describe('virtiofsd worker discovery', () => {
  it('assigns and records the first ready worker before reading its evidence', async () => {
    const deps = dependencies();
    const readFile = deps.readFile;
    let assigned = false;
    deps.readFile = jest.fn(async (filePath: string, encoding: BufferEncoding) => {
      if (filePath.endsWith('/children')) return '1100 1101';
      if (filePath === '/proc/1100/status') expect(assigned).toBe(true);
      return readFile(filePath, encoding);
    });
    const assign = jest.fn(async () => { assigned = true; });
    const record = jest.fn();

    const result = await waitForWorker(
      100, '/opt/virtiofsd', '/sys/fs/cgroup/awf-cloud-hypervisor/test',
      assign, record, deps,
    );

    expect(assign).toHaveBeenCalledTimes(1);
    expect(assign).toHaveBeenCalledWith(1100);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(result.identity);
    expect(result.identity).toMatchObject({ pid: 1100, startTime: '11000' });
    expect(result.evidence).toMatchObject({ pid: 1100, startTime: '11000' });
    expect(deps.readFile).not.toHaveBeenCalledWith('/proc/1101/comm', 'utf8');
    expect(deps.sleep).not.toHaveBeenCalled();
  });
});

describe('virtiofsd launch', () => {
  it('keeps the facade argv builder as the same public function', () => {
    expect(buildVirtiofsdArgs).toBe(buildLaunchArgs);
  });

  it('captures only the newest 256 KiB independently for stdout and stderr', () => {
    const deps = dependencies();
    const daemon = launchVirtiofsd('/opt/virtiofsd', [], {
      export: workspace,
      socketPath: '/run/awf/run/virtiofs-0.sock',
      logPath: '/run/awf/run/virtiofs-0.log',
      evidencePath: '/run/awf/run/virtiofs-0-confinement.json',
    }, { sharedDirectory: workspace.source }, deps);
    const limit = 256 * 1024;
    const stdout = Buffer.alloc(limit + 10, 'a');
    const stderr = 'b'.repeat(limit + 10);
    daemon.process.stdout?.emit('data', stdout);
    daemon.process.stdout?.emit('data', 'stdout tail');
    daemon.process.stderr?.emit('data', stderr);
    daemon.process.stderr?.emit('data', Buffer.from('stderr tail'));

    expect(daemon.stdout.contents()).toEqual(
      Buffer.concat([stdout, Buffer.from('stdout tail')]).subarray(-limit),
    );
    expect(daemon.stderr.contents()).toEqual(
      Buffer.from(`${stderr}stderr tail`).subarray(-limit),
    );
  });
});
