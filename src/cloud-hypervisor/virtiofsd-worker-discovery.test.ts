import { captureVirtiofsdProcessIdentity } from './virtiofsd-sandbox';
import { waitForWorker } from './virtiofsd-sandbox-worker';
import { dependencies, manager, workspace } from './virtiofsd.test-utils';

describe('VirtiofsdManager', () => {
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
