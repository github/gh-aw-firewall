/**
 * Branch-coverage tests for agent-volumes/hosts-file.ts.
 *
 * Targets the previously uncovered paths:
 *   Lines 53-57: enableHostAccess=true + localhostDetected=true →
 *                replace 127.0.0.1 localhost with gateway IP
 *   Lines 91-95: pruneStaleChrootStageDirs readdirSync failure → swallowed
 *                (triggered via dockerHostPathPrefix / DockerHostStaging)
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('../../test-helpers/mock-execa.test-utils').execaMockFactory());

jest.mock('../../logger', () => ({
  logger: {
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    debug: jest.fn(),
  },
}));

const mockReaddirSync = jest.fn();
const mockStatSync = jest.fn();
const mockWriteFileSync = jest.fn();

jest.mock('fs', () => {
  const actual = jest.requireActual<typeof import('fs')>('fs');
  return {
    ...actual,
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => mockReaddirSync(...args),
    statSync: (...args: Parameters<typeof actual.statSync>) => mockStatSync(...args),
    writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => mockWriteFileSync(...args),
  };
});

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { generateHostsFileMount } from './hosts-file';
import { WrapperConfig } from '../../types';
import { mockExecaSync } from '../../test-helpers/mock-execa.test-utils';

const actual = jest.requireActual<typeof import('fs')>('fs');

function makeConfig(overrides: Partial<WrapperConfig> = {}): WrapperConfig {
  return {
    allowDomains: 'example.com',
    agentCommand: 'echo test',
    workDir: '',            // set per-test to the temp dir
    allowedDomains: [],
    ...overrides,
  } as WrapperConfig;
}

function restoreDefaultFsMocks(): void {
  mockReaddirSync.mockImplementation((...args: Parameters<typeof actual.readdirSync>) =>
    actual.readdirSync(...args)
  );
  mockStatSync.mockImplementation((...args: Parameters<typeof actual.statSync>) =>
    actual.statSync(...args)
  );
  mockWriteFileSync.mockImplementation((...args: Parameters<typeof actual.writeFileSync>) =>
    actual.writeFileSync(...args)
  );
}

function createHostsFileTestHarness(
  prefix: string,
  options: {
    rootDir?: string;
    extraSetup?: () => void;
  } = {}
): {
  getTmpDir: () => string;
  setup: () => void;
  cleanup: () => void;
} {
  let tmpDir = '';

  return {
    getTmpDir: () => tmpDir,
    setup: () => {
      tmpDir = actual.mkdtempSync(path.join(options.rootDir ?? os.tmpdir(), prefix));
      jest.clearAllMocks();
      restoreDefaultFsMocks();
      options.extraSetup?.();
    },
    cleanup: () => {
      if (tmpDir) {
        actual.rmSync(tmpDir, { recursive: true, force: true });
        tmpDir = '';
      }
    },
  };
}

describe('generateHostsFileMount – localhostDetected branch', () => {
  const { getTmpDir, setup, cleanup } = createHostsFileTestHarness('awf-hosts-');

  beforeEach(setup);
  afterEach(cleanup);

  it('replaces 127.0.0.1 localhost with gateway IP when localhostDetected is true', () => {
    const gatewayIp = '172.17.0.1';

    // docker network inspect call
    mockExecaSync.mockReturnValue({ stdout: gatewayIp, stderr: '' });

    const config = makeConfig({
      workDir: getTmpDir(),
      allowedDomains: [],
      enableHostAccess: true,
      localhostDetected: true,
    });

    const mount = generateHostsFileMount(config);

    expect(mount).toMatch(/:\/host\/etc\/hosts:ro$/);
    const hostsPath = mount.split(':')[0];
    const content = fs.readFileSync(hostsPath, 'utf8');

    expect(content).toContain(`${gatewayIp}\thost.docker.internal`);
    expect(content).not.toMatch(/^127\.0\.0\.1\s+localhost/m);
    expect(content).toContain(`${gatewayIp}\tlocalhost`);
  });

  it('does not replace localhost when localhostDetected is false', () => {
    const gatewayIp = '172.17.0.1';
    mockExecaSync.mockReturnValue({ stdout: gatewayIp, stderr: '' });

    const config = makeConfig({
      workDir: getTmpDir(),
      allowedDomains: [],
      enableHostAccess: true,
      localhostDetected: false,
    });

    const mount = generateHostsFileMount(config);
    const hostsPath = mount.split(':')[0];
    const content = fs.readFileSync(hostsPath, 'utf8');

    expect(content).toContain(`${gatewayIp}\thost.docker.internal`);
    // localhost entry should not have been replaced with gateway IP
    expect(content).not.toContain(`${gatewayIp}\tlocalhost`);
  });

  it('does not inject host gateway mappings in topology mode', () => {
    const gatewayIp = '172.17.0.1';
    mockExecaSync.mockReturnValue({ stdout: gatewayIp, stderr: '' });

    const config = makeConfig({
      workDir: getTmpDir(),
      allowedDomains: [],
      enableHostAccess: true,
      localhostDetected: true,
      networkIsolation: true,
    });

    const mount = generateHostsFileMount(config);
    const hostsPath = mount.split(':')[0];
    const content = fs.readFileSync(hostsPath, 'utf8');

    expect(content).not.toContain(`${gatewayIp}\thost.docker.internal`);
    expect(content).not.toContain(`${gatewayIp}\tlocalhost`);
  });
});

describe('pruneStaleChrootStageDirs – error handling', () => {
  const { getTmpDir, setup, cleanup } = createHostsFileTestHarness('awf-prune-', {
    // Use /tmp/ prefix so shouldUseDockerHostStaging() returns true
    // (it requires paths starting with /tmp); os.tmpdir() on macOS
    // returns /var/folders/… which would skip the staging code path.
    rootDir: '/tmp',
    extraSetup: () => {
      mockExecaSync.mockReturnValue({ stdout: '', stderr: '' });
    },
  });

  beforeEach(setup);
  afterEach(cleanup);

  it('swallows readdirSync error when scanning chroot staging root fails', () => {
    // Trigger dockerHostPathPrefix path so pruneStaleChrootStageDirs is called
    mockReaddirSync.mockImplementationOnce(() => {
      throw new Error('EACCES: permission denied');
    });

    const config = makeConfig({
      workDir: getTmpDir(),
      allowedDomains: [],
      dockerHostPathPrefix: getTmpDir(),  // non-empty → shouldUseDockerHostStaging returns true
    });

    expect(() => generateHostsFileMount(config)).not.toThrow();
  });

  it('swallows statSync error for individual chroot staging directory entries', () => {
    // Create a chroot- dir inside the docker-host staging root so pruneStaleChrootStageDirs iterates over it
    const stageRoot = path.join(getTmpDir(), 'awf-docker-host-stage');
    const staleDir = path.join(stageRoot, 'chroot-stale');
    actual.mkdirSync(staleDir, { recursive: true });

    mockStatSync.mockImplementationOnce(() => {
      throw new Error('ENOENT: no such file');
    });

    const config = makeConfig({
      workDir: getTmpDir(),
      allowedDomains: [],
      dockerHostPathPrefix: getTmpDir(),
    });

    expect(() => generateHostsFileMount(config)).not.toThrow();
    expect(mockStatSync).toHaveBeenCalled();
  });
});

describe('generateHostsFileMount – EACCES writeFileSync fallback', () => {
  const { getTmpDir, setup, cleanup } = createHostsFileTestHarness('awf-eacces-');

  beforeEach(setup);
  afterEach(cleanup);

  it.each(['primary', 'fallback'])('keeps the %s hosts file agent-readable under umask 0177', route => {
    if (route === 'fallback') {
      mockWriteFileSync.mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      });
    }
    const chrootIdentity = { uid: 1000, gid: 1000 };
    const config = makeConfig({ workDir: getTmpDir(), chrootIdentity });
    const previous = process.umask(0o177);
    let mount: string;
    try {
      mount = generateHostsFileMount(config, { 'service.test': '192.0.2.1' });
    } finally {
      process.umask(previous);
    }

    const hostsPath = mount.split(':')[0];
    const stage = path.dirname(hostsPath);
    try {
      expect(mount).toBe(`${hostsPath}:/host/etc/hosts:ro`);
      expect(mockWriteFileSync).toHaveBeenCalledTimes(route === 'fallback' ? 2 : 1);
      if (route === 'fallback') expect(path.basename(stage)).toMatch(/^awf-chroot-/);
      expect(actual.statSync(stage).mode & 0o777).toBe(0o700);
      const stat = actual.statSync(hostsPath);
      expect(stat.mode & 0o777).toBe(0o644);
      if (process.getuid?.() === 0) {
        expect(stat.uid).toBe(0);
        // Like a file bind mount, expose the same inode without traversing the private stage.
        const guestHosts = path.join(getTmpDir(), 'hosts');
        actual.linkSync(hostsPath, guestHosts);
        actual.chmodSync(getTmpDir(), 0o711);
        expect(execFileSync('cat', [guestHosts], { ...chrootIdentity, encoding: 'utf8' }))
          .toContain('192.0.2.1\tservice.test\n');
      }
    } finally {
      actual.unlinkSync(hostsPath);
      actual.rmdirSync(stage);
    }
  });

  it('re-throws non-EACCES write errors', () => {
    const enoentError = Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    mockWriteFileSync.mockImplementationOnce(() => { throw enoentError; });

    const config = makeConfig({
      workDir: getTmpDir(),
      allowedDomains: [],
    });

    expect(() => generateHostsFileMount(config)).toThrow('ENOENT');
  });

  it('re-throws EACCES errors in staging mode (shared hostsRootDir – no safe fallback)', () => {
    // Use a /tmp-prefixed path so shouldUseDockerHostStaging() returns true,
    // meaning hostsRootDir is a shared staging directory.
    const stagingTmpDir = actual.mkdtempSync(path.join('/tmp', 'awf-staging-eacces-'));
    try {
      const eaccesError = Object.assign(new Error('EACCES'), { code: 'EACCES' });
      mockWriteFileSync.mockImplementationOnce(() => { throw eaccesError; });

      const config = makeConfig({
        workDir: stagingTmpDir,
        allowedDomains: [],
        dockerHostPathPrefix: stagingTmpDir,  // triggers useDockerHostStaging = true
      });

      // EACCES must propagate – no fallback when hostsRootDir is shared
      expect(() => generateHostsFileMount(config)).toThrow('EACCES');
      // The fallback writeFileSync must NOT have been called
      expect(mockWriteFileSync).toHaveBeenCalledTimes(1);
    } finally {
      actual.rmSync(stagingTmpDir, { recursive: true, force: true });
    }
  });

  it('emits diagnostic warning with uid/gid and stat info on EACCES fallback', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { logger } = require('../../logger');
    const eaccesError = Object.assign(new Error('EACCES'), { code: 'EACCES' });

    mockWriteFileSync
      .mockImplementationOnce(() => { throw eaccesError; })
      .mockImplementation((...args: Parameters<typeof actual.writeFileSync>) =>
        actual.writeFileSync(...args)
      );

    const config = makeConfig({
      workDir: getTmpDir(),
      allowedDomains: [],
    });

    generateHostsFileMount(config);

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warnMsg: string = logger.warn.mock.calls[0][0];
    expect(warnMsg).toContain('EACCES writing chroot hosts file');
    expect(warnMsg).toContain('Falling back');
    expect(warnMsg).toContain('chrootHostsDir:');
  });

  it('reports "(cannot stat)" when statSync fails during EACCES diagnostics', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { logger } = require('../../logger');
    const eaccesError = Object.assign(new Error('EACCES'), { code: 'EACCES' });

    // writeFileSync: first call EACCES, second call (fallback) succeeds
    mockWriteFileSync
      .mockImplementationOnce(() => { throw eaccesError; })
      .mockImplementation((...args: Parameters<typeof actual.writeFileSync>) =>
        actual.writeFileSync(...args)
      );

    // statSync: always throw during diagnostics (covers the catch blocks)
    mockStatSync.mockImplementation(() => { throw new Error('stat failed'); });

    const config = makeConfig({
      workDir: getTmpDir(),
      allowedDomains: [],
    });

    const mount = generateHostsFileMount(config);
    expect(mount).toMatch(/awf-chroot-[A-Za-z0-9]+\/hosts:\/host\/etc\/hosts:ro$/);

    const warnMsg: string = logger.warn.mock.calls[0][0];
    expect(warnMsg).toContain('(cannot stat)');
  });
});
