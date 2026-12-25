jest.mock('execa', () => {
  const helper = jest.requireActual<typeof import('./test-helpers/mock-execa.test-utils')>(
    './test-helpers/mock-execa.test-utils',
  );
  return helper.execaMockFactory();
});

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  fixArtifactPermissionsForRootless,
  fixPrivateStatePermissionsForRootless,
  isBenignArtifactPermissionError,
} from './artifact-permissions';
import { mockExecaSync } from './test-helpers/mock-execa.test-utils';
import { expectPreserveCleanupDockerRun } from './test-helpers/docker-test-fixtures.test-utils';

function makeTempDir(prefix = 'awf-artifact-perms-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('artifact-permissions', () => {
  let getuidSpy: jest.SpyInstance<number | undefined, []> | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    mockExecaSync.mockReturnValue({ stdout: '', stderr: '', exitCode: 0 });
  });

  afterEach(() => {
    getuidSpy?.mockRestore();
    getuidSpy = undefined;
  });

  it('skips rootless permission repair when running as root', () => {
    const auditDir = makeTempDir();
    try {
      getuidSpy = jest.spyOn(process, 'getuid').mockReturnValue(0);
      fixArtifactPermissionsForRootless([auditDir], undefined, undefined, undefined, undefined);
      expect(mockExecaSync.mock.calls.some(call => call[0] === 'docker')).toBe(false);
    } finally {
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it.each([
    { uid: 999, gid: 998, privateUid: 999, privateGid: 998, publicUid: 1000, publicGid: 1000 },
    { uid: 1001, gid: 0, privateUid: 1001, privateGid: 0, publicUid: 1001, publicGid: 1000 },
  ])('uses the caller identity only for private repair ($uid:$gid)', (ids) => {
    const dir = makeTempDir();
    const getuid = jest.spyOn(process, 'getuid').mockReturnValue(ids.uid);
    const getgid = jest.spyOn(process, 'getgid').mockReturnValue(ids.gid);
    try {
      expect(fixPrivateStatePermissionsForRootless([dir], undefined, undefined, undefined, undefined)).toBe(true);
      expect(mockExecaSync.mock.calls[0][1]).toEqual(expect.arrayContaining([
        `TUID=${ids.privateUid}`, `TGID=${ids.privateGid}`,
      ]));
      expect(fixArtifactPermissionsForRootless([dir], undefined, undefined, undefined, undefined)).toBe(true);
      expect(mockExecaSync.mock.calls[1][1]).toEqual(expect.arrayContaining([
        `TUID=${ids.publicUid}`, `TGID=${ids.publicGid}`,
      ]));
    } finally {
      getuid.mockRestore();
      getgid.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails private repair without an available caller GID', () => {
    const dir = makeTempDir();
    const getuid = jest.spyOn(process, 'getuid').mockReturnValue(999);
    const getgid = jest.spyOn(process, 'getgid').mockReturnValue(undefined as unknown as number);
    try {
      expect(fixPrivateStatePermissionsForRootless([dir], undefined, undefined, undefined, undefined)).toBe(false);
      expect(mockExecaSync).not.toHaveBeenCalled();
    } finally {
      getuid.mockRestore();
      getgid.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails private repair without an available caller UID', () => {
    const dir = makeTempDir();
    const getuid = jest.spyOn(process, 'getuid').mockReturnValue(undefined as unknown as number);
    try {
      expect(fixPrivateStatePermissionsForRootless([dir], undefined, undefined, undefined, undefined)).toBe(false);
      expect(mockExecaSync).not.toHaveBeenCalled();
    } finally {
      getuid.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('logs stderr when permission repair fails', () => {
    const auditDir = makeTempDir();
    let warnSpy: jest.SpyInstance | undefined;
    try {
      getuidSpy = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      warnSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockExecaSync.mockReturnValue({ stdout: '', stderr: 'no such image: agent:latest', exitCode: 1 });
      fixArtifactPermissionsForRootless([auditDir], undefined, undefined, undefined, undefined);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('no such image: agent:latest'));
    } finally {
      warnSpy?.mockRestore();
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('logs exit code without stderr when stderr is empty', () => {
    const auditDir = makeTempDir();
    let warnSpy: jest.SpyInstance | undefined;
    try {
      getuidSpy = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      warnSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockExecaSync.mockReturnValue({ stdout: '', stderr: '', exitCode: 1 });
      fixArtifactPermissionsForRootless([auditDir], undefined, undefined, undefined, undefined);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/failed.*exit 1/i));
      // Should NOT contain a colon suffix when stderr is empty
      const warnCall = warnSpy.mock.calls.find(c => typeof c[0] === 'string' && /exit 1/.test(c[0]));
      expect(warnCall?.[0]).not.toMatch(/exit 1\):/);
    } finally {
      warnSpy?.mockRestore();
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('logs stdout when stderr is empty and command writes only to stdout', () => {
    const auditDir = makeTempDir();
    let warnSpy: jest.SpyInstance | undefined;
    try {
      getuidSpy = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      warnSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockExecaSync.mockReturnValue({
        stdout: '[entrypoint] Timed out waiting for iptables init container after 30s',
        stderr: '',
        exitCode: 1,
      });
      fixArtifactPermissionsForRootless([auditDir], undefined, undefined, undefined, undefined);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Timed out waiting for iptables init container'));
    } finally {
      warnSpy?.mockRestore();
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('does not warn for benign permission errors on restricted runners', () => {
    const auditDir = makeTempDir();
    let errorSpy: jest.SpyInstance | undefined;
    try {
      getuidSpy = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockExecaSync.mockReturnValue({
        stdout: '',
        stderr: 'chmod: /fix: Operation not permitted',
        exitCode: 1,
      });
      fixArtifactPermissionsForRootless([auditDir], undefined, undefined, undefined, undefined);
      // At the default 'info' log level, the benign case is logged at debug
      // (suppressed) and must never surface as a [WARN] ... failed message.
      const warnedFailure = (errorSpy.mock.calls as unknown[][]).some(
        call => typeof call[0] === 'string' && /\[WARN\].*repair failed/i.test(call[0]),
      );
      expect(warnedFailure).toBe(false);
    } finally {
      errorSpy?.mockRestore();
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('treats standalone execa permission codes as benign permission errors', () => {
    expect(isBenignArtifactPermissionError({
      code: 'EACCES',
      message: 'Command failed with EACCES: chmod -R a+rX /tmp/awf-audit',
    })).toBe(true);
  });

  it.each([
    {
      dockerHostPathPrefix: '/host',
      imageRegistry: 'ghcr.io/github/gh-aw-firewall',
      imageTag: 'latest',
    },
    {
      dockerHostPathPrefix: '/runner',
      imageRegistry: 'registry.example.com/awf',
      imageTag: 'v1.2.3',
    },
    {
      dockerHostPathPrefix: ' runner/ ',
      imageRegistry: 'registry.example.com/awf',
      imageTag: 'v1.2.3',
    },
    {
      dockerHostPathPrefix: '/tmp',
      imageRegistry: 'ghcr.io/github/gh-aw-firewall',
      imageTag: 'latest',
    },
  ])('runs rootless permission repair with translated mount paths ($dockerHostPathPrefix)', (options) => {
    const auditDir = makeTempDir();
    try {
      getuidSpy = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      fixArtifactPermissionsForRootless(
        [auditDir],
        options.dockerHostPathPrefix,
        options.imageRegistry,
        options.imageTag,
        undefined,
      );
      expectPreserveCleanupDockerRun(mockExecaSync, { auditDir, ...options });
    } finally {
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('uses an explicitly available local image for rootless permission repair', () => {
    const auditDir = makeTempDir();
    try {
      getuidSpy = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      const repaired = fixArtifactPermissionsForRootless(
        [auditDir],
        undefined,
        'ghcr.io/github/gh-aw-firewall',
        'v1@sha256:deadbeef',
        undefined,
        'awf-enclave-mcp-server:local',
      );
      expect(repaired).toBe(true);
      expect(mockExecaSync).toHaveBeenCalledWith(
        'docker',
        expect.arrayContaining(['awf-enclave-mcp-server:local']),
        expect.objectContaining({ reject: false }),
      );
    } finally {
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('reports failed rootless permission repair', () => {
    const auditDir = makeTempDir();
    let warnSpy: jest.SpyInstance | undefined;
    try {
      getuidSpy = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      warnSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      mockExecaSync.mockReturnValue({ stdout: '', stderr: 'image unavailable', exitCode: 1 });
      expect(
        fixArtifactPermissionsForRootless([auditDir], undefined, undefined, undefined, undefined),
      ).toBe(false);
    } finally {
      warnSpy?.mockRestore();
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });

  it('reports failed rootless permission repair when the container exits by signal', () => {
    const auditDir = makeTempDir();
    try {
      getuidSpy = jest.spyOn(process, 'getuid').mockReturnValue(1001);
      mockExecaSync.mockReturnValue({ stdout: '', stderr: 'killed', exitCode: undefined });
      expect(
        fixArtifactPermissionsForRootless([auditDir], undefined, undefined, undefined, undefined),
      ).toBe(false);
    } finally {
      fs.rmSync(auditDir, { recursive: true, force: true });
    }
  });
});
