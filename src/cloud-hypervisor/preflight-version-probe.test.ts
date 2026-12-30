import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logger } from '../logger';
import {
  calculateSha256,
  cloudHypervisorPreflightTestHelpers,
  parseCloudHypervisorVersion,
  parseVirtiofsdVersion,
  runCloudHypervisorPreflight,
  VIRTIOFSD_RELEASE_VERSION,
} from './preflight';
import { config, dependencies, manifest, mockedExeca, usePreflightTestSetup } from './preflight.test-utils';
import { runVersionWithRetry } from './preflight-version-probe';

jest.mock('execa');

describe('isolated preflight version probe retries', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('retries transient failures with the bounded delay and stops on success', async () => {
    const runVersion = jest.fn()
      .mockRejectedValueOnce(new Error('transient I/O error'))
      .mockResolvedValue('cloud-hypervisor v53.0');
    const result = runVersionWithRetry({ runVersion }, '/snapshot/cloud-hypervisor');
    const assertion = expect(result).resolves.toBe('cloud-hypervisor v53.0');
    await jest.advanceTimersByTimeAsync(249);
    expect(runVersion).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await assertion;
    expect(runVersion.mock.calls).toEqual([
      ['/snapshot/cloud-hypervisor'], ['/snapshot/cloud-hypervisor'],
    ]);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects with the last failure after exactly three attempts', async () => {
    const failure = new Error('persistent I/O error');
    const runVersion = jest.fn().mockRejectedValue(failure);
    const result = runVersionWithRetry({ runVersion }, '/snapshot/cloud-hypervisor');
    const assertion = expect(result).rejects.toBe(failure);
    await jest.runAllTimersAsync();
    await assertion;
    expect(runVersion).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(['ENOENT', 'EACCES', 'EISDIR', 'ENOTDIR', 'ENOEXEC'])(
    'does not retry structured or message-only %s failures',
    async (code) => {
      for (const failure of [
        Object.assign(new Error('spawn failed'), { code }),
        new Error(`spawn failed: code=${code}`),
      ]) {
        const runVersion = jest.fn().mockRejectedValue(failure);
        await expect(runVersionWithRetry({ runVersion }, '/snapshot/cloud-hypervisor'))
          .rejects.toBe(failure);
        expect(runVersion).toHaveBeenCalledTimes(1);
        expect(jest.getTimerCount()).toBe(0);
      }
    },
  );
});

describe('Cloud Hypervisor preflight version probes', () => {
  usePreflightTestSetup();

  it('runs default version, tool, and digest host probes', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    mockedExeca
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: `node ${process.version.slice(1)}`,
        stderr: '',
      } as never)
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: '',
        stderr: 'unsupported flag',
      } as never);
    await expect(defaults.runVersion(process.execPath)).resolves.toContain(
      process.version.slice(1),
    );
    await expect(defaults.runVersion('/bin/false')).rejects.toThrow(
      /--version" exited with code/,
    );

    const mountPath = process.platform === 'darwin' ? '/sbin/mount' : '/usr/bin/mount';
    const mountDirectory = path.dirname(mountPath);
    const mountPaths = [mountPath];
    for (let ancestor = mountDirectory; ancestor !== path.parse(ancestor).root; ancestor = path.dirname(ancestor)) {
      mountPaths.push(ancestor);
    }
    jest.spyOn(fs, 'lstat').mockImplementation(async (filePath) => {
      if (!['/trusted', '/trusted/bin', '/trusted/bin/false', ...mountPaths].includes(String(filePath))) {
        throw Object.assign(new Error('missing tool'), { code: 'ENOENT' });
      }
      return {
        isFile: () => true,
        isSymbolicLink: () => false,
        mode: 0o100755,
        size: 1,
        uid: 0,
      } as Awaited<ReturnType<typeof fs.lstat>>;
    });
    jest.spyOn(fs, 'access').mockResolvedValue(undefined);
    process.env.PATH = `${path.delimiter}/trusted/bin${path.delimiter}${mountDirectory}`;
    await expect(defaults.assertToolAvailable('false'))
      .resolves.toBe('/trusted/bin/false');
    await expect(defaults.assertToolAvailable('mount'))
      .resolves.toBe(mountPath);
    await expect(defaults.assertToolAvailable('definitely-not-an-awf-tool'))
      .rejects.toThrow(/was not found on PATH/);

    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'awf-ch-preflight-digest-'));
    const target = path.join(directory, 'artifact');
    try {
      await fs.writeFile(target, 'verified artifact');
      await expect(calculateSha256(target)).resolves.toBe(
        createHash('sha256').update('verified artifact').digest('hex'),
      );
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('reports actionable version probe failures for signals and spawn errors', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    mockedExeca
      .mockResolvedValueOnce({
        exitCode: null,
        signal: 'SIGKILL',
        stdout: '',
        stderr: 'killed by host',
      } as never)
      .mockResolvedValueOnce({
        exitCode: undefined,
        signal: undefined,
        code: 'EACCES',
        shortMessage: 'Command failed with EACCES: spawn EACCES',
        stdout: '',
        stderr: '',
      } as never);

    await expect(defaults.runVersion('/snapshot/cloud-hypervisor')).rejects.toThrow(
      /terminated by signal SIGKILL \(exitCode=null, signalCode=SIGKILL\): killed by host/,
    );
    await expect(defaults.runVersion('/snapshot/cloud-hypervisor')).rejects.toThrow(
      /Permission denied executing "\/snapshot\/cloud-hypervisor --version".*exec-capable mount: code=EACCES; Command failed with EACCES: spawn EACCES/,
    );
    mockedExeca.mockResolvedValueOnce({
      exitCode: undefined,
      signal: undefined,
      code: 'EACCES',
      shortMessage: 'Command failed with EACCES: spawn EACCES',
      stdout: '',
      stderr: '',
    } as never);
    await expect(defaults.runVersion('/snapshot/cloud-hypervisor')).rejects.toMatchObject({
      code: 'EACCES',
    });
  });

  it('includes identity, mount, stat, and ACL diagnostics for EACCES version probes', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    (mockedExeca as unknown as jest.Mock).mockImplementation(async (
      command: string,
      args?: string[],
    ) => {
      if (command === '/snapshot/cloud-hypervisor') {
        return {
          exitCode: undefined,
          signal: undefined,
          code: 'EACCES',
          shortMessage: 'Command failed with EACCES: spawn EACCES',
          stdout: '',
          stderr: '',
        } as never;
      }
      if (command === '/usr/bin/getfacl') {
        return {
          exitCode: 0,
          stdout: `user::rwx\nuser:${args?.[3] ?? 'unknown'}:r-x`,
          stderr: '',
        } as never;
      }
      throw new Error(`unexpected command: ${String(command)}`);
    });
    jest.spyOn(fs, 'access').mockResolvedValue(undefined);
    jest.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (filePath === '/proc/self/mountinfo') {
        return '25 1 0:24 / / rw,relatime - ext4 /dev/root rw\n' +
          '26 25 0:25 / /snapshot rw,nosuid,nodev,noexec - tmpfs tmpfs rw\n';
      }
      return manifest();
    });
    jest.spyOn(fs, 'lstat').mockResolvedValue({
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => true,
      mode: 0o100555,
      uid: 0,
      gid: 0,
      size: 1,
    } as never);

    await expect(defaults.runVersion('/snapshot/cloud-hypervisor')).rejects.toThrow(
      /Cloud Hypervisor execution diagnostics:[\s\S]*identity: uid=[\s\S]*mount: \/snapshot type=tmpfs source=tmpfs options=rw,nosuid,nodev,noexec[\s\S]*\/snapshot\/cloud-hypervisor: stat=file,mode=0555,uid=0,gid=0,size=1; acl=/,
    );
  });

  it('reports a missing external binary without describing it as a permission failure', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    mockedExeca.mockRejectedValueOnce(
      Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
    );

    const error = await defaults.runVersion('/snapshot/cloud-hypervisor').catch((caught) => caught);
    expect(error).toMatchObject({ code: 'ENOENT' });
    expect((error as Error).message).toMatch(
      /Required external binary "\/snapshot\/cloud-hypervisor" is unavailable.*code=ENOENT/,
    );
    expect((error as Error).message).not.toMatch(/permission|executable|exec-capable/i);
  });

  it('parses Cloud Hypervisor release output', () => {
    expect(parseCloudHypervisorVersion('cloud-hypervisor v53.0')).toBe('53.0');
    expect(parseCloudHypervisorVersion('53.0')).toBe('53.0');
    expect(() => parseCloudHypervisorVersion('unknown')).toThrow(/Could not parse/);
  });

  it('parses and pins virtiofsd v1.13.3 output', () => {
    expect(VIRTIOFSD_RELEASE_VERSION).toBe('1.13.3');
    expect(parseVirtiofsdVersion('virtiofsd 1.13.3')).toBe('1.13.3');
    expect(parseVirtiofsdVersion('virtiofsd backend 1.10.0')).toBe('1.10.0');
    expect(() => parseVirtiofsdVersion('virtiofsd unknown')).toThrow(/Could not parse/);
  });

  it('retries a transient version-probe failure after digests already verified', async () => {
    const runVersion = jest.fn()
      .mockRejectedValueOnce(new Error('"cloud-hypervisor --version" exited with code undefined'))
      .mockResolvedValueOnce('cloud-hypervisor v53.0')
      .mockResolvedValueOnce('virtiofsd 1.13.3');
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ runVersion }),
    )).resolves.toBeDefined();
    expect(runVersion).toHaveBeenCalledTimes(3);
  });

  it('fails closed after exhausting version-probe retries', async () => {
    const runVersion = jest.fn().mockRejectedValue(
      new Error('"cloud-hypervisor --version" exited with code undefined'),
    );
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ runVersion }),
    )).rejects.toThrow(/exited with code undefined/);
    expect(runVersion).toHaveBeenCalledTimes(3);
  });

  it('does not retry deterministic version-probe failures like EACCES/ENOENT', async () => {
    const runVersion = jest.fn().mockRejectedValue(
      new Error(
        'Unable to execute "/snapshot/cloud-hypervisor --version"; verify the trusted Cloud ' +
        'Hypervisor artifact exists, is executable, and is complete: code=EACCES; spawn EACCES',
      ),
    );
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ runVersion }),
    )).rejects.toThrow(/code=EACCES/);
    expect(runVersion).toHaveBeenCalledTimes(1);
  });

  it('does not retry a structured error.code marking a deterministic failure', async () => {
    const runVersion = jest.fn().mockRejectedValue(
      Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
    );
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ runVersion }),
    )).rejects.toThrow(/spawn ENOENT/);
    expect(runVersion).toHaveBeenCalledTimes(1);
  });
});
