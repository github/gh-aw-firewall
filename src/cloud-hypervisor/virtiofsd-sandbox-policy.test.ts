import { VirtiofsdManager, buildVirtiofsdArgs, type VirtiofsdDependencies } from './virtiofsd';
import { findForbiddenVirtiofsdOption, verifyVirtiofsdSandbox } from './virtiofsd-sandbox';
import {
  cache, dependencies, manager, SQUASH_ARGS, WORKSPACE_IDENTITY, workspace,
} from './virtiofsd.test-utils';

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
