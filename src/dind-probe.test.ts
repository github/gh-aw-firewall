import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import execa from 'execa';
import { probeSplitFilesystem } from './dind-probe';

jest.mock('execa');
jest.mock('./docker-host', () => ({
  getAwfDockerBinary: () => '/usr/bin/docker',
  getLocalDockerEnv: () => ({ ...process.env }),
}));

const mockedExeca = execa as jest.MockedFunction<typeof execa>;

describe('probeSplitFilesystem', () => {
  let probeDir: string;

  beforeEach(() => {
    probeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-probe-test-'));
    jest.clearAllMocks();
  });

  afterEach(() => {
    fs.rmSync(probeDir, { recursive: true, force: true });
  });

  /** Helper: mock docker info (connectivity check) as successful */
  function mockDockerReachable() {
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);
  }

  /** Helper: mock docker info as unreachable */
  function mockDockerUnreachable() {
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
  }

  it.each([
    { umask: 0o022, dockerExitCode: 0 },
    { umask: 0o000, dockerExitCode: 0 },
    { umask: 0o022, dockerExitCode: 1 },
    { umask: 0o000, dockerExitCode: 1 },
  ])('creates private directories with umask $umask and Docker exit code $dockerExitCode', async ({
    umask,
    dockerExitCode,
  }) => {
    const parentDir = path.join(probeDir, 'new-parent');
    const workDir = path.join(parentDir, 'work');
    mockedExeca.mockResolvedValueOnce({ exitCode: dockerExitCode } as Awaited<ReturnType<typeof execa>>);
    if (dockerExitCode === 0) {
      mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as Awaited<ReturnType<typeof execa>>);
    }
    const previousUmask = process.umask(umask);

    try {
      const result = await probeSplitFilesystem(workDir);

      expect(result.inconclusive).toBe(dockerExitCode !== 0);
      expect(fs.statSync(parentDir).mode & 0o777).toBe(0o700);
      expect(fs.statSync(workDir).mode & 0o777).toBe(0o700);
      expect(fs.readdirSync(workDir)).toEqual([]);
    } finally {
      process.umask(previousUmask);
    }
  });

  it.each([0o700, 0o755, 0o777])('preserves existing directory permissions (%i)', async mode => {
    fs.chmodSync(probeDir, mode);
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as Awaited<ReturnType<typeof execa>>);

    await probeSplitFilesystem(probeDir);

    expect(fs.statSync(probeDir).mode & 0o777).toBe(mode);
  });

  it('returns no prefix when daemon can see runner filesystem directly', async () => {
    mockDockerReachable();
    // Direct mount succeeds (exit code 0)
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);

    const result = await probeSplitFilesystem(probeDir);

    expect(result.prefix).toBeUndefined();
    expect(result.splitDetected).toBe(false);
    expect(result.inconclusive).toBe(false);
    // 1 docker info + 1 probe
    expect(mockedExeca).toHaveBeenCalledTimes(2);
  });

  it('returns /host when direct mount fails but /host prefix works', async () => {
    mockDockerReachable();
    // Direct mount: file not found (exit code 1)
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    // /host prefix succeeds
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);

    const result = await probeSplitFilesystem(probeDir);

    expect(result.prefix).toBe('/host');
    expect(result.splitDetected).toBe(true);
    expect(result.inconclusive).toBe(false);
    // 1 docker info + 1 direct + 1 /host
    expect(mockedExeca).toHaveBeenCalledTimes(3);
    // Verify /host call uses prefixed path
    const hostCallArgs = mockedExeca.mock.calls[2][1] as string[];
    expect(hostCallArgs).toContain(`type=bind,source=/host${probeDir},target=/probe,readonly`);
  });

  it('returns /runner when /host fails but /runner prefix works', async () => {
    mockDockerReachable();
    // Direct mount: file not found
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    // /host prefix: file not found
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    // /runner prefix succeeds
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);

    const result = await probeSplitFilesystem(probeDir);

    expect(result.prefix).toBe('/runner');
    expect(result.splitDetected).toBe(true);
    expect(result.inconclusive).toBe(false);
    // 1 docker info + 3 probes
    expect(mockedExeca).toHaveBeenCalledTimes(4);
  });

  it('returns /tmp/gh-aw when /host and /runner fail but /tmp/gh-aw prefix works', async () => {
    mockDockerReachable();
    // Direct mount: file not found
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    // /host prefix: file not found
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    // /runner prefix: file not found
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    // /tmp/gh-aw prefix succeeds
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);

    const result = await probeSplitFilesystem(probeDir);

    expect(result.prefix).toBe('/tmp/gh-aw');
    expect(result.splitDetected).toBe(true);
    expect(result.inconclusive).toBe(false);
    // 1 docker info + 4 probes
    expect(mockedExeca).toHaveBeenCalledTimes(5);
    // Verify /tmp/gh-aw call uses prefixed path
    const ghAwCallArgs = mockedExeca.mock.calls[4][1] as string[];
    expect(ghAwCallArgs).toContain(`type=bind,source=/tmp/gh-aw${probeDir},target=/probe,readonly`);
  });

  it('returns splitDetected=true when no candidate prefix works', async () => {
    mockDockerReachable();
    // Direct mount: file not found
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    // /host prefix: file not found
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    // /runner prefix: file not found
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    // /tmp/gh-aw prefix: file not found
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);

    const result = await probeSplitFilesystem(probeDir);

    expect(result.prefix).toBeUndefined();
    expect(result.splitDetected).toBe(true);
    expect(result.inconclusive).toBe(false);
    // 1 docker info + 4 probes
    expect(mockedExeca).toHaveBeenCalledTimes(5);
  });

  it('returns inconclusive when Docker daemon is unreachable (fail-fast)', async () => {
    mockDockerUnreachable();

    const result = await probeSplitFilesystem(probeDir);

    expect(result.prefix).toBeUndefined();
    expect(result.splitDetected).toBe(false);
    expect(result.inconclusive).toBe(true);
    // Only 1 call (docker info) — no probe attempts
    expect(mockedExeca).toHaveBeenCalledTimes(1);
  });

  it('returns inconclusive when docker info times out', async () => {
    mockedExeca.mockRejectedValueOnce(new Error('timed out'));

    const result = await probeSplitFilesystem(probeDir);

    expect(result.prefix).toBeUndefined();
    expect(result.splitDetected).toBe(false);
    expect(result.inconclusive).toBe(true);
    expect(mockedExeca).toHaveBeenCalledTimes(1);
  });

  it('returns inconclusive when direct probe gets infrastructure error (exit 125)', async () => {
    mockDockerReachable();
    // Direct mount: infrastructure error (e.g., image pull failure)
    mockedExeca.mockResolvedValueOnce({ exitCode: 125 } as any);

    const result = await probeSplitFilesystem(probeDir);

    expect(result.prefix).toBeUndefined();
    expect(result.splitDetected).toBe(false);
    expect(result.inconclusive).toBe(true);
    // Stops after infra error — doesn't try prefixes
    expect(mockedExeca).toHaveBeenCalledTimes(2);
  });

  it('returns inconclusive when the direct probe times out without throwing', async () => {
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({ timedOut: true, exitCode: undefined } as any);

    expect(await probeSplitFilesystem(probeDir)).toEqual({
      prefix: undefined, splitDetected: false, inconclusive: true,
    });
    expect(mockedExeca).toHaveBeenCalledTimes(2);
  });

  it('treats a missing daemon-side bind source as a split filesystem without creating it', async () => {
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({
      exitCode: 125,
      stderr: 'docker: Error response from daemon: invalid mount config for type "bind": bind source path does not exist: /missing',
    } as any);
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);

    expect(await probeSplitFilesystem(probeDir)).toEqual({
      prefix: '/host', splitDetected: true, inconclusive: false,
    });
    expect(mockedExeca.mock.calls[1][1]).toContain('--mount');
  });

  it('escapes commas and quotes in bind source paths', async () => {
    const workDir = path.join(probeDir, 'comma,quote"');
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);

    await probeSplitFilesystem(workDir);

    expect(mockedExeca.mock.calls[1][1]).toContain(
      `type=bind,"source=${workDir.replace(/"/g, '""')}",target=/probe,readonly`,
    );
  });

  it('returns inconclusive when direct probe throws (timeout/ENOENT)', async () => {
    mockDockerReachable();
    // Direct mount throws (e.g., execa timeout)
    mockedExeca.mockRejectedValueOnce(new Error('ETIMEDOUT'));

    const result = await probeSplitFilesystem(probeDir);

    expect(result.prefix).toBeUndefined();
    expect(result.splitDetected).toBe(false);
    expect(result.inconclusive).toBe(true);
    expect(mockedExeca).toHaveBeenCalledTimes(2);
  });

  it('handles error during probe setup gracefully', async () => {
    // Use a temp dir, then remove write permissions to force writeFileSync to fail
    const restrictedDir = path.join(probeDir, 'restricted');
    fs.mkdirSync(restrictedDir);
    fs.chmodSync(restrictedDir, 0o444);

    const result = await probeSplitFilesystem(path.join(restrictedDir, 'sub'));

    expect(result.prefix).toBeUndefined();
    expect(result.splitDetected).toBe(false);
    expect(result.inconclusive).toBe(true);

    // Restore permissions for cleanup
    fs.chmodSync(restrictedDir, 0o755);
  });

  it('cleans up sentinel file after successful probe', async () => {
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);

    await probeSplitFilesystem(probeDir);

    const files = fs.readdirSync(probeDir).filter(f => f.startsWith('.awf-fs-probe-'));
    expect(files).toHaveLength(0);
  });

  it('cleans up sentinel file after failed probe', async () => {
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);
    mockedExeca.mockResolvedValueOnce({ exitCode: 1 } as any);

    await probeSplitFilesystem(probeDir);

    const files = fs.readdirSync(probeDir).filter(f => f.startsWith('.awf-fs-probe-'));
    expect(files).toHaveLength(0);
  });

  it('uses busybox image for the probe', async () => {
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);

    await probeSplitFilesystem(probeDir);

    // Second call is the actual probe (first is docker info)
    const callArgs = mockedExeca.mock.calls[1][1] as string[];
    expect(callArgs).toContain('busybox:latest');
    expect(mockedExeca.mock.calls.map(call => call[0])).toEqual(['/usr/bin/docker', '/usr/bin/docker']);
  });

  it('does not pull the pre-provisioned probe image when skip-pull is set', async () => {
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);
    expect((await probeSplitFilesystem(probeDir, { skipPull: true })).inconclusive).toBe(false);
    expect(mockedExeca.mock.calls[1][1]).toContain('--pull=never');
  });

  it('fails inconclusively when the no-pull probe image is unavailable', async () => {
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({ exitCode: 125, stderr: 'image not found' } as any);
    expect(await probeSplitFilesystem(probeDir, { skipPull: true })).toEqual({
      prefix: undefined, splitDetected: false, inconclusive: true,
    });
  });

  it('uses 10s timeout for probe and 5s for connectivity check', async () => {
    mockDockerReachable();
    mockedExeca.mockResolvedValueOnce({ exitCode: 0 } as any);

    await probeSplitFilesystem(probeDir);

    // First call: docker info (5s timeout)
    const infoOptions = (mockedExeca.mock.calls[0] as any)[2];
    expect(infoOptions.timeout).toBe(5000);
    // Second call: probe (10s timeout)
    const probeOptions = (mockedExeca.mock.calls[1] as any)[2];
    expect(probeOptions.timeout).toBe(10000);
    expect(probeOptions.reject).toBe(false);
  });
});
