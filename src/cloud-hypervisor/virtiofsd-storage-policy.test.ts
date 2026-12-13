import { stageVirtiofsdMount } from './virtiofsd-mount-staging';
import {
  cache, dependencies, enforcement, manager, processMock, SQUASH_ARGS, STAGED_ROOT, workspace,
} from './virtiofsd.test-utils';

describe('VirtiofsdManager', () => {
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
