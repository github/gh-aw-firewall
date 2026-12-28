import execa, { type ExecaChildProcess } from 'execa';
import type { CloudHypervisorCgroup } from './launcher';
import type { CloudHypervisorCleanupHandle } from './cleanup-registry';
import { VirtiofsdManager, buildVirtiofsdArgs } from './virtiofsd';
import { VIRTIOFSD_ENVIRONMENT } from './virtiofsd-sandbox';
import { buildVirtiofsdArgs as buildLaunchArgs, launchVirtiofsd } from './virtiofsd-launch';
import {
  cache, dependencies, manager, processMock, SQUASH_ARGS, WORKSPACE_IDENTITY, workspace,
} from './virtiofsd.test-utils';

jest.mock('execa', () => jest.fn());

describe('VirtiofsdManager', () => {
  const { runTool, captureTool } = manager()['dependencies'];
  it.each([
    { tool: runTool, expected: undefined },
    { tool: captureTool, expected: 'output' },
  ])('isolates $tool from the host environment', async ({ tool, expected }) => {
    (execa as unknown as jest.Mock)
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'output' })
      .mockResolvedValueOnce({ exitCode: 1, stderr: ' failed ', stdout: 'output' });

    await expect(tool('mount', ['--version'])).resolves.toBe(expected);
    expect(execa).toHaveBeenLastCalledWith('mount', ['--version'], {
      reject: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' },
      extendEnv: false,
    });
    await expect(tool('mount', ['--version'])).rejects.toThrow('mount --version exited with code 1: failed');

    (execa as unknown as jest.Mock)
      .mockResolvedValueOnce({ exitCode: 1, stderr: '   ', stdout: ' output ' });
    await expect(tool('mount', ['--version'])).rejects.toThrow('mount --version exited with code 1: output');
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
    const started = manager(deps);
    await expect(started.start([workspace])).rejects.toThrow(/exited before socket readiness/);
    expect(deps.rm).toHaveBeenCalledWith('/run/awf/run/virtiofs-0.sock', { force: true });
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

  it('retains failed bind cleanup so a later stop can retry it', async () => {
    let unmountAttempts = 0;
    const deps = dependencies({
      runTool: jest.fn(async (command: string) => {
        if (command.endsWith('umount') && ++unmountAttempts === 1) {
          throw new Error('busy');
        }
      }),
    });
    const started = manager(deps);
    await started.start([cache]);

    await expect(started.stop()).rejects.toThrow('busy');
    await expect(started.stop()).resolves.toBeUndefined();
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
