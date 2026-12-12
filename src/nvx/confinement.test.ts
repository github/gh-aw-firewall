import {
  buildNvxConstrainedLaunchCommand,
  computeNvxCgroupLimits,
  verifyNvxConfinement,
  type NvxConfinementVerifierDependencies,
} from './confinement';
import { resolveNvxHostPids } from './confinement-host-pids';
import { verifyNvxCgroup } from './confinement-verify-cgroup';
import {
  verifyNvxNamespaces,
  verifyNvxProcessIdentity,
  verifyStableNvxProcessIdentity,
} from './confinement-verify-process';
import { verifyNvxThreads } from './confinement-verify-threads';

const PID = 4242;
const LAUNCHER_PID = 4200;
const RUN_ID = 'a'.repeat(32);
const CGROUP = `/sys/fs/cgroup/awf-nvx/${RUN_ID}`;

function procStat(pid: number, startTime: string): string {
  return `${pid} (openvmm) ${['S', ...Array(18).fill('0'), startTime, '0'].join(' ')}`;
}

function status(taskId: number, overrides: Partial<Record<string, string>> = {}): string {
  const values = {
    Pid: String(taskId),
    Tgid: String(PID),
    Uid: '1000 1000 1000 1000',
    Gid: '1001 1001 1001 1001',
    Groups: '',
    CapInh: '00000000000000c0',
    CapPrm: '00000000000000c0',
    CapEff: '00000000000000c0',
    CapBnd: '00000000000000c0',
    CapAmb: '00000000000000c0',
    NoNewPrivs: '1',
    Seccomp: '2',
    ...overrides,
  };
  return Object.entries(values).map(([key, value]) => `${key}:\t${value}`).join('\n');
}

function dependencies(overrides: {
  executable?: string;
  executableIdentityMismatch?: boolean;
  status?: string;
  finalStartTime?: string;
  cgroupPids?: string;
  taskListings?: string[][];
  extraFiles?: Record<string, string>;
  taskStartTime?: (taskId: number, read: number) => string;
  vanishedTasks?: readonly number[];
  finalExecutableIdentityMismatch?: boolean;
} = {}): NvxConfinementVerifierDependencies {
  let processStatReads = 0;
  let executableStats = 0;
  const taskListings = [...(overrides.taskListings ?? [])];
  const taskStatReads = new Map<number, number>();
  const files: Record<string, string> = {
    [`/proc/${PID}/task/${PID}/status`]: overrides.status ?? status(PID),
    [`/proc/${PID}/task/${PID}/stat`]: procStat(PID, '22222'),
    [`/proc/${PID}/cgroup`]: `0::/awf-nvx/${RUN_ID}\n`,
    [`${CGROUP}/cgroup.procs`]:
      overrides.cgroupPids ?? `${LAUNCHER_PID}\n${PID}\n`,
    [`${CGROUP}/memory.max`]: '805306368\n',
    [`${CGROUP}/cpu.max`]: '300000 100000\n',
    [`${CGROUP}/pids.max`]: '256\n',
    ...overrides.extraFiles,
  };
  return {
    readFile: jest.fn(async (filePath) => {
      if (filePath === `/proc/${PID}/stat`) {
        processStatReads += 1;
        return procStat(
          PID,
          processStatReads === 1 ? '11111' : overrides.finalStartTime ?? '11111',
        );
      }
      const taskMatch = filePath.match(new RegExp(`^/proc/${PID}/task/(\\d+)/(stat|status)$`));
      if (taskMatch && overrides.vanishedTasks?.includes(Number(taskMatch[1]))) {
        throw Object.assign(new Error(`ENOENT: ${filePath}`), { code: 'ENOENT' });
      }
      if (taskMatch?.[2] === 'stat' && overrides.taskStartTime) {
        const taskId = Number(taskMatch[1]);
        const read = (taskStatReads.get(taskId) ?? 0) + 1;
        taskStatReads.set(taskId, read);
        return procStat(taskId, overrides.taskStartTime(taskId, read));
      }
      const value = files[filePath];
      if (value === undefined) throw new Error(`unexpected read: ${filePath}`);
      return value;
    }),
    readlink: jest.fn(async (filePath) => {
      if (filePath === `/proc/${PID}/exe`) {
        return overrides.executable ?? '/trusted/openvmm';
      }
      if (filePath === `/proc/${PID}/ns/net`) return 'net:[4026533000]';
      if (filePath === `/proc/${PID}/ns/mnt`) return 'mnt:[4026533001]';
      throw new Error(`unexpected readlink: ${filePath}`);
    }),
    readdir: jest.fn(async () => taskListings.shift() ?? [String(PID)]),
    realpath: jest.fn().mockResolvedValue('/trusted/openvmm'),
    stat: jest.fn(async (filePath) => {
      if (filePath === '/trusted/openvmm') return { dev: 10n, ino: 20n };
      if (filePath === `/proc/${PID}/exe`) {
        executableStats += 1;
        const mismatch = executableStats === 1
          ? overrides.executableIdentityMismatch
          : overrides.finalExecutableIdentityMismatch;
        return mismatch ? { dev: 10n, ino: 21n } : { dev: 10n, ino: 20n };
      }
      return { dev: 0n, ino: 4026533000n };
    }),
  };
}

function verificationOptions() {
  const command = buildNvxConstrainedLaunchCommand({
    tools: {
      ip: '/usr/sbin/ip',
      bwrap: '/usr/bin/bwrap',
      setpriv: '/usr/bin/setpriv',
    },
    namespaceName: 'awfnvx-test',
    identity: { uid: 1000, gid: 1001 },
    nvxRoot: `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}`,
    runDirectory: `/var/lib/awf-nvx/runs/${RUN_ID}`,
    systemReadOnlyPaths: [
      '/usr',
      '/bin',
      '/lib',
      '/lib64',
      '/etc/ssl',
    ],
    shareRoots: [{
      source: '/workspace',
      jailPath: '/mnt/awf-nvx-shares/workspace',
      mode: 'rw',
    }],
    nvxArguments: ['sandbox', 'run'],
  });
  return {
    openvmmPid: PID,
    expectedOpenvmmExecutable: '/trusted/openvmm',
    expectedCgroupPids: [LAUNCHER_PID, PID],
    identity: { uid: 1000, gid: 1001 },
    launchPolicy: command.confinementPolicy,
    networkNamespace: 'awfnvx-test',
    expectedMountNamespaceInode: '4026533001',
    cgroupPath: CGROUP,
    cgroupLimits: {
      memoryMax: '805306368',
      cpuMax: '300000 100000',
      pidsMax: '256',
    },
  };
}

describe('NVX host confinement', () => {
  describe('supervised readiness', () => {
    const options = {
      cgroupPath: CGROUP, launcherPid: LAUNCHER_PID, sandboxPid: 4210,
      reportedPid: 2, startTimeTicks: 11111, nvxRoot: '/trusted',
    };
    const cgroupPids = `${PID}\n4210\n${LAUNCHER_PID}\n`;
    const childStatus = `PPid:\t4210\nNSpid:\t${PID}\t2\n`;

    it('translates the reported PID using only the run cgroup and verified executables', async () => {
      const deps = dependencies({ cgroupPids, extraFiles: { [`/proc/${PID}/status`]: childStatus } });
      await expect(resolveNvxHostPids(options, deps)).resolves.toEqual({
        supervisorPid: 4210, openvmmPid: PID,
      });

      expect(deps.readFile).not.toHaveBeenCalledWith('/proc/2/status', 'utf8');
    });

    it('rejects a supervisor that does not match the trusted NVX executable', async () => {
      const deps = dependencies({ cgroupPids, extraFiles: { [`/proc/${PID}/status`]: childStatus } });
      const stat = deps.stat;
      deps.stat = async (filePath) => filePath === '/proc/4210/exe'
        ? { dev: 0n, ino: 9n }
        : stat(filePath);
      await expect(resolveNvxHostPids(options, deps)).rejects.toThrow(/trusted nvx executable/);
    });

    it.each([
      { members: `${cgroupPids}9999\n` },
      { status: `PPid:\t4200\nNSpid:\t${PID}\t2` },
      { status: `PPid:\t4210\nNSpid:\t${PID}\t3` },
      { status: `PPid:\t4210\nNSpid:\t${PID}` },
      { ticks: 11112 },
      { mismatch: true },
    ])('rejects a mismatched ready identity %j', (change) => {
      const deps = dependencies({
        cgroupPids: change.members ?? cgroupPids,
        executableIdentityMismatch: change.mismatch,
        extraFiles: { [`/proc/${PID}/status`]: change.status ?? childStatus },
      });
      return expect(resolveNvxHostPids({
        ...options, startTimeTicks: change.ticks ?? options.startTimeTicks,
      }, deps)).rejects.toThrow(/NVX/);
    });
  });

  it('builds a shell-free namespace, filesystem-jail, and privilege-drop chain', () => {
    const result = buildNvxConstrainedLaunchCommand({
      tools: {
        ip: '/usr/sbin/ip',
        bwrap: '/usr/bin/bwrap',
        setpriv: '/usr/bin/setpriv',
      },
      namespaceName: 'awfnvx-abc123',
      identity: { uid: 1000, gid: 1001 },
      nvxRoot: `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}`,
      runDirectory: `/var/lib/awf-nvx/runs/${RUN_ID}`,
      systemReadOnlyPaths: [
        '/usr',
        '/bin',
        '/lib',
        '/lib64',
        '/etc/ssl',
      ],
      nvxArguments: ['sandbox', 'run'],
    });

    expect(result.command).toBe('/usr/sbin/ip');
    expect(result.args).not.toContain('--preserve-fds');
    expect(result.args.find((argument) => argument.includes('import ctypes'))).toContain(
      '[(os.fstat(fd), os.set_inheritable(fd, True)) for fd in (8, 9)]',
    );
    expect(result.args.slice(0, 4)).toEqual([
      'netns', 'exec', 'awfnvx-abc123', '/usr/bin/bwrap',
    ]);
    expect(result.args).toEqual(expect.arrayContaining([
      '--unshare-pid',
      '--as-pid-1',
      '--unshare-ipc',
      '--block-fd', '3',
      '--json-status-fd', '4',
      '--perms', '0444',
      '--file', '5', '/run/openvmm-seccomp.bpf',
      '--clearenv',
      '--setenv', 'TERM', 'dumb',
      '--setenv', 'HOME', '/nonexistent',
      '--setenv', 'TMPDIR', '/run/awf-nvx',
      '--setenv', 'XDG_STATE_HOME', '/run/awf-nvx/state',
      '--dir', '/etc',
      '--dir', '/opt',
      '--dir', '/run',
      '--dev-bind', '/dev/kvm',
      '--ro-bind', `/var/lib/awf-nvx/runs/${RUN_ID}/resolv.conf`, '/etc/resolv.conf',
      '--ro-bind', `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}/nvx`, '/opt/awf-nvx/bin/nvx',
      '--bind', `/var/lib/awf-nvx/runs/${RUN_ID}`,
      '--clear-groups',
      '--no-new-privs',
      '--inh-caps=-all',
      '--bounding-set=-all',
      '--ambient-caps=-all',
      '/usr/bin/python3',
      '/run/openvmm-seccomp.bpf',
      '/opt/awf-nvx/bin/nvx',
      'sandbox', 'run',
    ]));
    expect(result.args).not.toContain('/dev/net/tun');
    expect(result.args).not.toContain('/bin/sh');
    expect(result.args).not.toContain('--seccomp');
    expect(result.args.indexOf('/usr/bin/setpriv'))
      .toBeLessThan(result.args.indexOf('/usr/bin/python3'));
    expect(result.args[result.args.indexOf('/usr/bin/python3') + 2])
      .toContain('PR_SET_SECCOMP');
    expect(result.confinementPolicy.supplementaryGroups).toEqual([]);
    expect(result.confinementPolicy.capabilities.effective)
      .toBe('0000000000000000');
    expect(result.allowCallerMount).toBe(false);
  });

  it('rejects broad or caller-controlled filesystem roots', () => {
    expect(() => buildNvxConstrainedLaunchCommand({
      tools: {
        ip: '/usr/sbin/ip',
        bwrap: '/usr/bin/bwrap',
        setpriv: '/usr/bin/setpriv',
      },
      namespaceName: 'awfnvx-test',
      identity: { uid: 1000, gid: 1001 },
      nvxRoot: `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}`,
      runDirectory: `/var/lib/awf-nvx/runs/${RUN_ID}`,
      systemReadOnlyPaths: ['/usr', '/home/runner'],
      nvxArguments: [],
    })).toThrow(/rejects system root/);
  });

  it('rejects caller-controlled artifact and run directory roots', () => {
    const baseOptions = {
      tools: {
        ip: '/usr/sbin/ip',
        bwrap: '/usr/bin/bwrap',
        setpriv: '/usr/bin/setpriv',
      },
      namespaceName: 'awfnvx-test',
      identity: { uid: 1000, gid: 1001 },
      systemReadOnlyPaths: ['/usr', '/bin', '/lib', '/lib64', '/etc/ssl'],
      nvxArguments: [],
    };
    expect(() => buildNvxConstrainedLaunchCommand({
      ...baseOptions,
      nvxRoot: '/',
      runDirectory: `/var/lib/awf-nvx/runs/${RUN_ID}`,
    })).toThrow(/per-run path/);
    expect(() => buildNvxConstrainedLaunchCommand({
      ...baseOptions,
      nvxRoot: `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}`,
      runDirectory: '/tmp/awf-nvx',
    })).toThrow(/per-run path/);
    expect(() => buildNvxConstrainedLaunchCommand({
      ...baseOptions,
      nvxRoot: `/var/lib/awf-nvx/trusted-artifacts/run-${'b'.repeat(32)}`,
      runDirectory: `/var/lib/awf-nvx/runs/${RUN_ID}`,
    })).toThrow(/share one run ID/);
  });

  it('grants caller-mount capabilities only when a share is present', () => {
    const result = buildNvxConstrainedLaunchCommand({
      tools: {
        ip: '/usr/sbin/ip',
        bwrap: '/usr/bin/bwrap',
        setpriv: '/usr/bin/setpriv',
      },
      namespaceName: 'awfnvx-test',
      identity: { uid: 1000, gid: 1001 },
      nvxRoot: `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}`,
      runDirectory: `/var/lib/awf-nvx/runs/${RUN_ID}`,
      systemReadOnlyPaths: ['/usr'],
      shareRoots: [{
        source: '/workspace',
        jailPath: '/mnt/awf-nvx-shares/workspace',
        mode: 'rw',
      }],
      nvxArguments: [],
    });
    expect(result.allowCallerMount).toBe(true);
    expect(result.args).toEqual(expect.arrayContaining([
      '--inh-caps=-all,+setgid,+setuid',
      '--bounding-set=-all,+setgid,+setuid',
      '--ambient-caps=-all,+setgid,+setuid',
    ]));
    expect(result.confinementPolicy.capabilities.effective)
      .toBe('00000000000000c0');
  });

  it('computes explicit memory, CPU, and PID limits', () => {
    expect(computeNvxCgroupLimits({
      guestMemoryMib: 512,
      vcpuCount: 2,
      hostPidsMax: 256,
    })).toEqual({
      memoryMax: String(768 * 1024 * 1024),
      cpuMax: '300000 100000',
      pidsMax: '256',
    });
  });

  describe('NVX confinement verification modules', () => {
    const procDirectory = `/proc/${PID}`;

    it.each([
      [{ finalStartTime: '33333' },
        `NVX confinement detected a process identity race: OpenVMM pid ${PID} ` +
        'start time changed from 11111 to 33333'],
      [{ finalExecutableIdentityMismatch: true },
        'NVX confinement detected a process identity race: OpenVMM executable changed from ' +
        '"/trusted/openvmm" (10:20) to "/trusted/openvmm" (10:21)'],
    ])('rechecks the original process identity with %j', async (overrides, message) => {
      const deps = dependencies(overrides);
      const initialIdentity = await verifyNvxProcessIdentity(
        procDirectory, '/trusted/openvmm', deps,
      );

      expect(initialIdentity).toEqual({
        startTimeTicks: '11111',
        executable: '/trusted/openvmm',
        executableIdentity: { dev: 10n, ino: 20n },
      });
      await expect(verifyStableNvxProcessIdentity(
        procDirectory, PID, initialIdentity, deps,
      )).rejects.toThrow(new Error(message));
    });

    it('rejects an executable link change even when its device and inode are unchanged', async () => {
      const deps = dependencies();
      const initialIdentity = await verifyNvxProcessIdentity(
        procDirectory, '/trusted/openvmm', deps,
      );
      jest.mocked(deps.readlink).mockResolvedValueOnce('/replaced/openvmm');

      await expect(verifyStableNvxProcessIdentity(
        procDirectory, PID, initialIdentity, deps,
      )).rejects.toThrow(new Error(
        'NVX confinement detected a process identity race: OpenVMM executable changed from ' +
        '"/trusted/openvmm" (10:20) to "/replaced/openvmm" (10:20)',
      ));
    });

    it.each([
      ['net:[1]', 'mnt:[4026533001]', 'NVX OpenVMM is not in the expected network namespace'],
      ['net:[4026533000]', 'mnt:[1]',
        'NVX OpenVMM is not in the expected filesystem jail namespace'],
    ])('rejects namespace mismatches for %s and %s', async (network, mount, message) => {
      const deps = dependencies();
      jest.mocked(deps.readlink).mockResolvedValueOnce(network).mockResolvedValueOnce(mount);

      await expect(verifyNvxNamespaces(
        procDirectory, verificationOptions(), deps,
      )).rejects.toThrow(new Error(message));
    });

    it('returns cgroup evidence independently with sorted, deduplicated expected PIDs', async () => {
      const deps = dependencies({ cgroupPids: `${PID}\n${LAUNCHER_PID}\n` });
      const options = {
        ...verificationOptions(),
        expectedCgroupPids: [PID, LAUNCHER_PID, PID],
      };

      await expect(verifyNvxCgroup(procDirectory, options, deps)).resolves.toEqual({
        path: CGROUP,
        membership: `/awf-nvx/${RUN_ID}`,
        processIds: [LAUNCHER_PID, PID],
        limits: options.cgroupLimits,
      });
      expect(deps.readFile).toHaveBeenCalledTimes(5);
      for (const operation of ['readlink', 'readdir', 'realpath', 'stat'] as const) {
        expect(deps[operation]).not.toHaveBeenCalled();
      }
    });

    it('rejects cgroup membership before reading PIDs or limits', async () => {
      const deps = dependencies({
        extraFiles: { [`${procDirectory}/cgroup`]: '0::/unexpected\n' },
      });

      await expect(verifyNvxCgroup(
        procDirectory, verificationOptions(), deps,
      )).rejects.toThrow(new Error(
        `NVX confinement found cgroup /unexpected, expected /awf-nvx/${RUN_ID}`,
      ));
      expect(deps.readFile).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['memory.max', 'memoryMax'],
      ['cpu.max', 'cpuMax'],
      ['pids.max', 'pidsMax'],
    ] as const)('rejects an unexpected %s limit', async (fileName, key) => {
      const options = verificationOptions();
      const deps = dependencies({ extraFiles: { [`${CGROUP}/${fileName}`]: 'max\n' } });

      await expect(verifyNvxCgroup(procDirectory, options, deps)).rejects.toThrow(new Error(
        `NVX confinement found ${key}=max, expected ${options.cgroupLimits[key]}`,
      ));
    });

    it('defers the final thread sample and rejects a new unconfined worker', async () => {
      const worker = PID + 1;
      const deps = dependencies({
        taskListings: [[String(PID)], [String(PID), String(worker)]],
        extraFiles: {
          [`${procDirectory}/task/${worker}/stat`]: procStat(worker, '22223'),
          [`${procDirectory}/task/${worker}/status`]: status(worker, { Seccomp: '0' }),
        },
      });
      const threads = await verifyNvxThreads(procDirectory, verificationOptions(), deps);

      expect(deps.readdir).toHaveBeenCalledTimes(1);
      expect(deps.readFile).not.toHaveBeenCalledWith(
        `${procDirectory}/task/${worker}/status`, 'utf8',
      );
      await expect(threads.verifyFinalThreadSet()).rejects.toThrow(new Error(
        `NVX OpenVMM thread ${worker} does not have seccomp filter mode 2`,
      ));
      expect(deps.readdir).toHaveBeenCalledTimes(2);
    });

    it('requires the main thread in the final thread set', async () => {
      const deps = dependencies({ taskListings: [[String(PID)], [String(PID + 1)]] });
      const threads = await verifyNvxThreads(procDirectory, verificationOptions(), deps);

      await expect(threads.verifyFinalThreadSet()).rejects.toThrow(new Error(
        `NVX confinement final task set is missing main thread ${PID}`,
      ));
    });
  });

  it('verifies executable, identity, threads, namespaces, and cgroup limits', async () => {
    await expect(verifyNvxConfinement(
      verificationOptions(),
      dependencies(),
    )).resolves.toEqual(expect.objectContaining({
      schemaVersion: 1,
      process: expect.objectContaining({
        pid: PID,
        executable: '/trusted/openvmm',
        threadCount: 1,
      }),
      namespaces: {
        network: 'net:[4026533000]',
        mount: 'mnt:[4026533001]',
      },
      cgroup: expect.objectContaining({
        processIds: [LAUNCHER_PID, PID],
      }),
    }));
  });

  it('checks confinement before rechecking threads and process identity in order', async () => {
    const deps = dependencies({
      taskListings: [
        [String(PID), String(PID + 1)],
        [String(PID), String(PID + 1), String(PID + 2)],
      ],
      extraFiles: {
        [`/proc/${PID}/task/${PID + 1}/status`]: status(PID + 1),
        [`/proc/${PID}/task/${PID + 2}/status`]: status(PID + 2),
      },
      taskStartTime: (taskId, read) => (
        taskId === PID + 1 && read > 1 ? '33333' : '22222'
      ),
    });

    await expect(verifyNvxConfinement(verificationOptions(), deps)).resolves.toEqual(
      expect.objectContaining({ process: expect.objectContaining({ threadCount: 3 }) }),
    );

    const checks = Object.entries(deps).flatMap(([operation, dependency]) => {
      const { mock } = dependency as jest.Mock;
      return mock.calls.map(([filePath], index) => ({
        order: mock.invocationCallOrder[index],
        check: `${operation} ${filePath}`,
      }));
    }).sort((left, right) => left.order - right.order).map(({ check }) => check);

    expect(checks).toEqual([
      'realpath /trusted/openvmm',
      'stat /trusted/openvmm',
      `readFile /proc/${PID}/stat`,
      `readlink /proc/${PID}/exe`,
      `stat /proc/${PID}/exe`,
      `readdir /proc/${PID}/task`,
      `readFile /proc/${PID}/task/${PID}/stat`,
      `readFile /proc/${PID}/task/${PID}/status`,
      `readFile /proc/${PID}/task/${PID + 1}/stat`,
      `readFile /proc/${PID}/task/${PID + 1}/status`,
      `readFile /proc/${PID}/cgroup`,
      `readFile ${CGROUP}/cgroup.procs`,
      `readFile ${CGROUP}/memory.max`,
      `readFile ${CGROUP}/cpu.max`,
      `readFile ${CGROUP}/pids.max`,
      `readlink /proc/${PID}/ns/net`,
      'stat /run/netns/awfnvx-test',
      `readlink /proc/${PID}/ns/mnt`,
      `readdir /proc/${PID}/task`,
      `readFile /proc/${PID}/task/${PID}/stat`,
      `readFile /proc/${PID}/task/${PID + 1}/stat`,
      `readFile /proc/${PID}/task/${PID + 1}/stat`,
      `readFile /proc/${PID}/task/${PID + 1}/status`,
      `readFile /proc/${PID}/task/${PID + 2}/stat`,
      `readFile /proc/${PID}/task/${PID + 2}/status`,
      `readFile /proc/${PID}/stat`,
      `readlink /proc/${PID}/exe`,
      `stat /proc/${PID}/exe`,
    ]);
  });

  it.each([
    ['executable substitution', {
      executable: '/usr/bin/python3',
      executableIdentityMismatch: true,
    }, /executable/],
    ['supplementary group retention', {
      status: status(PID, { Groups: '27' }),
    }, /supplementary groups/],
    ['mismatched UID', {
      status: status(PID, { Uid: '1000 1000 0 1000' }),
    }, /unexpected UID/],
    ['missing GID', {
      status: status(PID, { Gid: '' }),
    }, /unexpected GID/],
    ['malformed UID', {
      status: status(PID, { Uid: 'invalid' }),
    }, /NVX UID is malformed/],
    ['missing seccomp', {
      status: status(PID, { Seccomp: '0' }),
    }, /seccomp filter mode 2/],
    ['additional capability', {
      status: status(PID, { CapEff: '00000000000001c0' }),
    }, /unexpected CapEff/],
    ['unexpected cgroup process', {
      cgroupPids: `${LAUNCHER_PID}\n${PID}\n9999\n`,
    }, /cgroup PIDs/],
    ['PID reuse race', { finalStartTime: '33333' },
      /process identity race: OpenVMM pid 4242 start time changed from 11111 to 33333/],
    ['executable replacement during verification', { finalExecutableIdentityMismatch: true },
      /process identity race: OpenVMM executable changed/],
    ['a new thread outside the confinement policy', {
      taskListings: [[String(PID)], [String(PID), String(PID + 1)]],
      extraFiles: {
        [`/proc/${PID}/task/${PID + 1}/stat`]: procStat(PID + 1, '22223'),
        [`/proc/${PID}/task/${PID + 1}/status`]: status(PID + 1, { Seccomp: '0' }),
      },
    }, /thread 4243 does not have seccomp filter mode 2/],
    ['a vanished main thread', { vanishedTasks: [PID] }, /ENOENT/],
    ['an oversized final thread set', {
      taskListings: [[String(PID)], Array.from({ length: 257 }, (_, index) => String(PID + index))],
    }, /257 threads, exceeding the 256-thread verification limit/],
  ])('fails closed on %s', async (_label, overrides, error) => {
    await expect(verifyNvxConfinement(
      verificationOptions(),
      dependencies(overrides),
    )).rejects.toThrow(error);
  });

  describe('benign thread churn', () => {
    const workerFiles = {
      [`/proc/${PID}/task/${PID + 1}/stat`]: procStat(PID + 1, '22223'),
      [`/proc/${PID}/task/${PID + 1}/status`]: status(PID + 1),
    };

    it('accepts and verifies a worker thread created between samples', async () => {
      const deps = dependencies({
        taskListings: [[String(PID)], [String(PID), String(PID + 1)]],
        extraFiles: workerFiles,
      });
      await expect(verifyNvxConfinement(verificationOptions(), deps)).resolves.toEqual(
        expect.objectContaining({ process: expect.objectContaining({ threadCount: 2 }) }),
      );
      expect(deps.readFile).toHaveBeenCalledWith(`/proc/${PID}/task/${PID + 1}/status`, 'utf8');
    });

    it('accepts a worker thread exiting between samples', async () => {
      await expect(verifyNvxConfinement(verificationOptions(), dependencies({
        taskListings: [[String(PID), String(PID + 1)], [String(PID)]],
        extraFiles: workerFiles,
      }))).resolves.toEqual(
        expect.objectContaining({ process: expect.objectContaining({ threadCount: 1 }) }),
      );
    });

    it('accepts a worker thread exiting between readdir and read', async () => {
      await expect(verifyNvxConfinement(verificationOptions(), dependencies({
        taskListings: [[String(PID), String(PID + 1)], [String(PID), String(PID + 1)]],
        vanishedTasks: [PID + 1],
      }))).resolves.toEqual(
        expect.objectContaining({ process: expect.objectContaining({ threadCount: 1 }) }),
      );
    });

    it('re-verifies a recycled thread ID instead of trusting the earlier sample', async () => {
      const deps = dependencies({
        taskListings: [[String(PID), String(PID + 1)], [String(PID), String(PID + 1)]],
        extraFiles: workerFiles,
        taskStartTime: (taskId, read) => (taskId === PID + 1 && read > 1 ? '33334' : '22222'),
      });
      await expect(verifyNvxConfinement(verificationOptions(), deps)).resolves.toEqual(
        expect.objectContaining({ process: expect.objectContaining({ threadCount: 2 }) }),
      );
      const statusReads = (deps.readFile as jest.Mock).mock.calls
        .filter(([filePath]) => filePath === `/proc/${PID}/task/${PID + 1}/status`);
      expect(statusReads).toHaveLength(2);
    });
  });
});
