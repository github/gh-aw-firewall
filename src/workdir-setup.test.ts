import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('fs', () => require('./test-helpers/fs-mock-factory.test-utils').fsMockFactory());

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('./host-env', () => require('./test-helpers/fs-mock-factory.test-utils').hostEnvMockFactory());

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('./host-identity', () => require('./test-helpers/fs-mock-factory.test-utils').hostIdentityMockFactory());

const actualFs = jest.requireActual<typeof import('fs')>('fs');

import { prepareWorkDirectories, workdirSetupTestHelpers } from './workdir-setup';
import { resolveLogPaths } from './log-paths';
import { getRealUserHome } from './host-identity';
import { getSafeHostGid } from './host-env';

function setupWorkdirFixture({ cleanupChrootHome = true } = {}) {
  let tempDir = '';

  const buildConfig = (overrides: Record<string, unknown> = {}) => ({
    workDir: tempDir,
    sslBump: false,
    allowedDomains: [] as string[],
    agentCommand: 'echo test',
    logLevel: 'info' as const,
    keepContainers: false,
    buildLocal: false,
    imageRegistry: 'ghcr.io/github/gh-aw-firewall',
    imageTag: 'latest',
    ...overrides,
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdir-setup-test-'));
    jest.clearAllMocks();
    (fs.chownSync as unknown as jest.Mock).mockImplementation(() => undefined);
    (fs.fchownSync as jest.Mock).mockReset();
    // Restore chmodSync to its default passthrough (clearAllMocks doesn't reset implementations)
    (fs.chmodSync as jest.Mock).mockImplementation(
      (...args: Parameters<typeof actualFs.chmodSync>) => actualFs.chmodSync(...args),
    );
    (fs.mkdirSync as jest.Mock).mockImplementation(
      (...args: Parameters<typeof actualFs.mkdirSync>) => actualFs.mkdirSync(...args),
    );
    (fs.accessSync as jest.Mock).mockImplementation(
      (...args: Parameters<typeof actualFs.accessSync>) => actualFs.accessSync(...args),
    );
    (getRealUserHome as jest.Mock).mockReturnValue(tempDir);
  });

  afterEach(() => {
    if (!tempDir) {
      return;
    }

    fs.rmSync(tempDir, { recursive: true, force: true });
    if (cleanupChrootHome) {
      fs.rmSync(`${tempDir}-chroot-home`, { recursive: true, force: true });
    }
  });

  return {
    buildConfig,
    get tempDir() {
      return tempDir;
    },
  };
}

describe('prepareWorkDirectories', () => {
  const fixture = setupWorkdirFixture();
  const { buildConfig } = fixture;

  describe('log/state directory setup', () => {
    it('creates agent logs directory', () => {
      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(logPaths.agentLogs)).toBe(true);
      expect(fs.statSync(logPaths.agentLogs).isDirectory()).toBe(true);
    });

    it('creates session-state directory', () => {
      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(logPaths.sessionState)).toBe(true);
      expect(fs.statSync(logPaths.sessionState).isDirectory()).toBe(true);
    });

    it('creates squid logs directory', () => {
      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(logPaths.squidLogs)).toBe(true);
      expect(fs.statSync(logPaths.squidLogs).isDirectory()).toBe(true);
    });

    it('creates api-proxy logs directory', () => {
      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(logPaths.apiProxyLogs)).toBe(true);
      expect(fs.statSync(logPaths.apiProxyLogs).isDirectory()).toBe(true);
    });

    it('creates a private runtime marker directory even when agentTimeout is unset', () => {
      const config = buildConfig({ enableApiProxy: false, agentTimeout: undefined });
      const logPaths = resolveLogPaths(config);
      const runtimeDir = path.join(logPaths.apiProxyLogs, 'agent-runtime');

      prepareWorkDirectories(config, logPaths);

      expect(fs.statSync(runtimeDir).isDirectory()).toBe(true);
      expect(fs.statSync(runtimeDir).mode & 0o777).toBe(0o700);
    });

    it('degrades with a warning when agent-runtime is a stale symlink instead of aborting startup', () => {
      const config = buildConfig({ enableApiProxy: false, agentTimeout: undefined });
      const logPaths = resolveLogPaths(config);
      const outsideTarget = path.join(config.workDir, 'outside-target');
      fs.mkdirSync(logPaths.apiProxyLogs, { recursive: true });
      fs.mkdirSync(outsideTarget, { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(logPaths.apiProxyLogs, 'agent-runtime'));

      expect(() => prepareWorkDirectories(config, logPaths)).not.toThrow();
      expect(fs.lstatSync(path.join(logPaths.apiProxyLogs, 'agent-runtime')).isSymbolicLink()).toBe(true);
      expect(fs.readdirSync(outsideTarget)).toEqual([]);
    });

    it('creates cli-proxy logs directory', () => {
      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(logPaths.cliProxyLogs)).toBe(true);
      expect(fs.statSync(logPaths.cliProxyLogs).isDirectory()).toBe(true);
    });

    it('creates /tmp/gh-aw/mcp-logs with mode 0o777', () => {
      const mcpLogsDir = '/tmp/gh-aw/mcp-logs';
      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(mcpLogsDir)).toBe(true);
      const mode = fs.statSync(mcpLogsDir).mode & 0o777;
      expect(mode).toBe(0o777);
    });

    it('forces pre-existing mcp logs directory to mode 0o777', () => {
      const mcpLogsDir = '/tmp/gh-aw/mcp-logs';
      fs.mkdirSync(mcpLogsDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(mcpLogsDir, 0o700);

      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      const mode = fs.statSync(mcpLogsDir).mode & 0o777;
      expect(mode).toBe(0o777);
    });

    it('does not throw when chmod on pre-existing mcp-logs dir fails with EPERM', () => {
      const mcpLogsDir = '/tmp/gh-aw/mcp-logs';
      fs.mkdirSync(mcpLogsDir, { recursive: true, mode: 0o700 });

      // Simulate EPERM: directory owned by another user (e.g., MCP gateway)
      const eperm = new Error("EPERM: operation not permitted, chmod '/tmp/gh-aw/mcp-logs'") as NodeJS.ErrnoException;
      eperm.code = 'EPERM';
      (fs.chmodSync as jest.Mock).mockImplementation((target: fs.PathLike, mode: fs.Mode) => {
        if (target === mcpLogsDir) throw eperm;
        actualFs.chmodSync(target, mode);
      });

      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      expect(() => prepareWorkDirectories(config, logPaths)).not.toThrow();
    });

    it('does not throw when chmod on pre-existing mcp-logs dir fails with EROFS', () => {
      const mcpLogsDir = '/tmp/gh-aw/mcp-logs';
      fs.mkdirSync(mcpLogsDir, { recursive: true, mode: 0o700 });

      const erofs = new Error("EROFS: read-only file system, chmod '/tmp/gh-aw/mcp-logs'") as NodeJS.ErrnoException;
      erofs.code = 'EROFS';
      (fs.chmodSync as jest.Mock).mockImplementation((target: fs.PathLike, mode: fs.Mode) => {
        if (target === mcpLogsDir) throw erofs;
        actualFs.chmodSync(target, mode);
      });

      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      expect(() => prepareWorkDirectories(config, logPaths)).not.toThrow();
    });

    it('rethrows non-EPERM/EROFS errors when chmod on pre-existing mcp-logs dir fails', () => {
      const mcpLogsDir = '/tmp/gh-aw/mcp-logs';
      fs.mkdirSync(mcpLogsDir, { recursive: true, mode: 0o700 });

      const eio = new Error("EIO: i/o error, chmod '/tmp/gh-aw/mcp-logs'") as NodeJS.ErrnoException;
      eio.code = 'EIO';
      (fs.chmodSync as jest.Mock).mockImplementation((target: fs.PathLike, mode: fs.Mode) => {
        if (target === mcpLogsDir) throw eio;
        actualFs.chmodSync(target, mode);
      });

      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      expect(() => prepareWorkDirectories(config, logPaths)).toThrow(eio);
    });

    it('falls back to world-writable squid logs when squid chown fails', () => {
      const proxyLogsDir = path.join(fixture.tempDir, 'proxy-logs');
      (fs.chownSync as unknown as jest.Mock).mockImplementation((targetPath: fs.PathLike) => {
        if (String(targetPath) === proxyLogsDir) {
          throw new Error('chown failed');
        }
      });

      const config = buildConfig({ proxyLogsDir });
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      const mode = fs.statSync(proxyLogsDir).mode & 0o777;
      expect(mode).toBe(0o777);
    });

    it('repairs squid logs ownership even when directory pre-exists', () => {
      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      // Pre-create the squid logs directory (simulates leftover from crashed run)
      fs.mkdirSync(logPaths.squidLogs, { recursive: true });

      prepareWorkDirectories(config, logPaths);

      // chown should still be called (onAfterEnsure, not just onCreate)
      expect(fs.chownSync).toHaveBeenCalledWith(logPaths.squidLogs, 13, 13);
    });

    it('tolerates both chown and chmod failure on squid logs (best-effort)', () => {
      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      (fs.chownSync as unknown as jest.Mock).mockImplementation((targetPath: fs.PathLike) => {
        if (String(targetPath) === logPaths.squidLogs) {
          throw new Error('chown failed');
        }
      });
      (fs.chmodSync as jest.Mock).mockImplementation((targetPath: fs.PathLike) => {
        if (String(targetPath) === logPaths.squidLogs) {
          throw new Error('chmod failed');
        }
        actualFs.chmodSync(targetPath as string, 0o777);
      });

      // Should not throw — container entrypoint preflight will handle it
      expect(() => prepareWorkDirectories(config, logPaths)).not.toThrow();
    });
  });

  describe('MCP log pruning', () => {
    it('removes subdirectories older than 24 hours', () => {
      const mcpLogsDir = path.join(fixture.tempDir, 'mcp-logs');
      fs.mkdirSync(mcpLogsDir, { recursive: true });

      // Create a "stale" subdir and set its mtime to 25 hours ago
      const staleDir = path.join(mcpLogsDir, 'stale-session');
      fs.mkdirSync(staleDir);
      const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
      fs.utimesSync(staleDir, oldTime, oldTime);

      // Create a "fresh" subdir (mtime is now)
      const freshDir = path.join(mcpLogsDir, 'fresh-session');
      fs.mkdirSync(freshDir);

      workdirSetupTestHelpers.pruneStaleMcpLogDirs(mcpLogsDir);

      expect(fs.existsSync(staleDir)).toBe(false);
      expect(fs.existsSync(freshDir)).toBe(true);
    });

    it('skips files (only prunes directories)', () => {
      const mcpLogsDir = path.join(fixture.tempDir, 'mcp-logs');
      fs.mkdirSync(mcpLogsDir, { recursive: true });

      const staleFile = path.join(mcpLogsDir, 'old-file.log');
      fs.writeFileSync(staleFile, 'data');
      const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
      fs.utimesSync(staleFile, oldTime, oldTime);

      workdirSetupTestHelpers.pruneStaleMcpLogDirs(mcpLogsDir);

      expect(fs.existsSync(staleFile)).toBe(true);
    });

    it('tolerates unreadable directory without throwing', () => {
      expect(() => {
        workdirSetupTestHelpers.pruneStaleMcpLogDirs('/nonexistent/path');
      }).not.toThrow();
    });
  });

  describe('chroot home bind-mount preparation', () => {
    it('creates chroot home directory when it does not exist', () => {
      const emptyHomeDir = `${fixture.tempDir}-chroot-home`;
      expect(fs.existsSync(emptyHomeDir)).toBe(false);

      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(emptyHomeDir)).toBe(true);
      expect(fs.statSync(emptyHomeDir).isDirectory()).toBe(true);
    });

    it('uses existing chroot home directory if already present', () => {
      const emptyHomeDir = `${fixture.tempDir}-chroot-home`;
      fs.mkdirSync(emptyHomeDir, { recursive: true });
      const statBefore = fs.statSync(emptyHomeDir);

      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      const statAfter = fs.statSync(emptyHomeDir);
      expect(statAfter.ino).toBe(statBefore.ino);
    });

    it('creates missing home subdirectories with correct ownership', () => {
      const copilotDir = path.join(fixture.tempDir, '.copilot');
      if (fs.existsSync(copilotDir)) {
        fs.rmSync(copilotDir, { recursive: true, force: true });
      }

      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(copilotDir)).toBe(true);
      expect(fs.chownSync).toHaveBeenCalledWith(copilotDir, 1000, 1000);
    });

    it('creates .gemini directory when geminiApiKey is provided', () => {
      const geminiDir = path.join(fixture.tempDir, '.gemini');
      if (fs.existsSync(geminiDir)) {
        fs.rmSync(geminiDir, { recursive: true, force: true });
      }

      const config = buildConfig({ geminiApiKey: 'test-key' });
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(geminiDir)).toBe(true);
    });

    it('leaves a pre-existing legacy Gemini settings symlink and its target untouched', () => {
      const emptyHomeDir = `${fixture.tempDir}-chroot-home`;
      const settingsDir = path.join(emptyHomeDir, '.awf');
      const target = path.join(fixture.tempDir, 'target');
      const settingsPath = path.join(settingsDir, 'gemini-cli-system-settings.json');
      fs.mkdirSync(settingsDir, { recursive: true });
      fs.writeFileSync(target, 'unchanged');
      fs.symlinkSync(target, settingsPath);

      const config = buildConfig({ enableApiProxy: true, geminiApiKey: 'test-key' });
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);
      expect(fs.lstatSync(settingsPath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(target, 'utf8')).toBe('unchanged');
    });

    it('creates .gemini directory when googleApiKey is provided', () => {
      const geminiDir = path.join(fixture.tempDir, '.gemini');
      if (fs.existsSync(geminiDir)) {
        fs.rmSync(geminiDir, { recursive: true, force: true });
      }

      const config = buildConfig({ googleApiKey: 'test-key' });
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(geminiDir)).toBe(true);
    });

    it('repairs ownership on existing .gemini directory for vertex runs', () => {
      const geminiDir = path.join(fixture.tempDir, '.gemini');
      fs.mkdirSync(geminiDir, { recursive: true });
      const geminiInode = actualFs.statSync(geminiDir).ino;
      const ownedInodes: number[] = [];
      (fs.fchownSync as jest.Mock).mockImplementation((fd: number) => {
        ownedInodes.push(actualFs.fstatSync(fd).ino);
      });

      const config = buildConfig({ googleApiKey: 'test-key' });
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(ownedInodes).toContain(geminiInode);
    });

    it('does not create .gemini directory when geminiApiKey is not provided', () => {
      const geminiDir = path.join(fixture.tempDir, '.gemini');
      if (fs.existsSync(geminiDir)) {
        fs.rmSync(geminiDir, { recursive: true, force: true });
      }

      const config = buildConfig();
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(geminiDir)).toBe(false);
    });

    it('creates configured runner tool cache directory segments with correct ownership', () => {
      const runnerToolCacheParent = path.join(fixture.tempDir, 'runner-work');
      const runnerToolCachePath = path.join(runnerToolCacheParent, '_tool');
      expect(fs.existsSync(runnerToolCachePath)).toBe(false);

      const config = buildConfig({ runnerToolCachePath });
      const logPaths = resolveLogPaths(config);

      prepareWorkDirectories(config, logPaths);

      expect(fs.existsSync(runnerToolCachePath)).toBe(true);
      expect(fs.statSync(runnerToolCachePath).isDirectory()).toBe(true);
      expect(fs.chownSync).toHaveBeenCalledWith(runnerToolCacheParent, 1000, 1000);
      expect(fs.chmodSync).toHaveBeenCalledWith(runnerToolCacheParent, 0o755);
      expect(fs.chownSync).toHaveBeenCalledWith(runnerToolCachePath, 1000, 1000);
      expect(fs.chmodSync).toHaveBeenCalledWith(runnerToolCachePath, 0o755);
    });

    it('throws when runnerToolCachePath contains a pre-existing non-root-owned intermediate symlink', () => {
      const realDir = path.join(fixture.tempDir, 'real-dir');
      const symlinkDir = path.join(fixture.tempDir, 'link-to-real');
      fs.mkdirSync(realDir, { recursive: true });
      fs.symlinkSync(realDir, symlinkDir);
      const runnerToolCachePath = path.join(symlinkDir, 'child');

      const config = buildConfig({ runnerToolCachePath });
      const logPaths = resolveLogPaths(config);

      expect(() => prepareWorkDirectories(config, logPaths)).toThrow(
        `Refusing to use symlink as directory: ${symlinkDir}`
      );
    });

    it('prepares chroot mountpoint for fallback runner tool cache under home', () => {
      const runnerToolCachePath = path.join(fixture.tempDir, 'work', '_tool');
      fs.mkdirSync(runnerToolCachePath, { recursive: true });

      const savedRunnerToolCache = process.env.RUNNER_TOOL_CACHE;
      delete process.env.RUNNER_TOOL_CACHE;
      try {
        const config = buildConfig();
        const logPaths = resolveLogPaths(config);

        prepareWorkDirectories(config, logPaths);
      } finally {
        if (savedRunnerToolCache !== undefined) {
          process.env.RUNNER_TOOL_CACHE = savedRunnerToolCache;
        }
      }

      const chrootWorkDir = path.join(`${fixture.tempDir}-chroot-home`, 'work');
      const chrootToolCacheDir = path.join(chrootWorkDir, '_tool');
      expect(fs.existsSync(chrootToolCacheDir)).toBe(true);
      expect(fs.statSync(chrootToolCacheDir).isDirectory()).toBe(true);
      expect(fs.fchownSync).toHaveBeenCalledWith(expect.any(Number), 1000, 1000);
      expect(fs.statSync(chrootWorkDir).mode & 0o777).toBe(0o755);
      expect(fs.statSync(chrootToolCacheDir).mode & 0o777).toBe(0o755);
    });
  });
});

describe('prepareLogDirectories (sub-function)', () => {
  const fixture = setupWorkdirFixture({ cleanupChrootHome: false });
  const { buildConfig } = fixture;

  it('creates all log directories without touching chroot home', () => {
    const config = buildConfig();
    const logPaths = resolveLogPaths(config);
    workdirSetupTestHelpers.prepareLogDirectories(logPaths);

    expect(fs.existsSync(logPaths.agentLogs)).toBe(true);
    expect(fs.existsSync(logPaths.sessionState)).toBe(true);
    expect(fs.existsSync(logPaths.squidLogs)).toBe(true);
    expect(fs.existsSync(logPaths.apiProxyLogs)).toBe(true);
    expect(fs.existsSync(logPaths.cliProxyLogs)).toBe(true);
    // chroot home must NOT have been created
    expect(fs.existsSync(`${fixture.tempDir}-chroot-home`)).toBe(false);
  });

  it('pre-creates the api-proxy log dir where a shared /tmp prefix redirects it', () => {
    // --proxy-logs-dir outside /tmp (e.g. ${RUNNER_TEMP}) + shared /tmp prefix:
    // the daemon writes token-usage.jsonl to /tmp<dir>, so that dir must exist
    // and be writable by the non-root api-proxy before startup.
    const outsideTmp = `/awf-workdir-setup-test-${path.basename(fixture.tempDir)}`;
    const translatedRoot = path.join('/tmp', outsideTmp);
    try {
      const logPaths = {
        ...resolveLogPaths(buildConfig()),
        apiProxyLogs: path.join(outsideTmp, 'api-proxy-logs'),
        cliProxyLogs: path.join(outsideTmp, 'cli-proxy-logs'),
      };
      // The runner-side source dir itself is outside /tmp and may not be creatable here.
      (fs.mkdirSync as unknown as jest.Mock).mockImplementation(
        (dir: fs.PathLike, opts?: fs.MakeDirectoryOptions) =>
          String(dir).startsWith(outsideTmp) ? undefined : actualFs.mkdirSync(dir, opts),
      );
      (fs.chmodSync as unknown as jest.Mock).mockImplementation(
        (p: fs.PathLike, mode: fs.Mode) => (String(p).startsWith(outsideTmp) ? undefined : actualFs.chmodSync(p, mode)),
      );
      const statAs = (real: typeof actualFs.statSync) => (p: fs.PathLike) =>
        real(String(p).startsWith(outsideTmp) ? fixture.tempDir : p);
      (fs.lstatSync as unknown as jest.Mock).mockImplementation(statAs(actualFs.lstatSync));
      (fs.statSync as unknown as jest.Mock).mockImplementation(statAs(actualFs.statSync));

      workdirSetupTestHelpers.prepareLogDirectories(logPaths, '/tmp');

      const translated = path.join(translatedRoot, 'api-proxy-logs');
      expect(actualFs.statSync(translated).isDirectory()).toBe(true);
      expect(actualFs.statSync(translated).mode & 0o777).toBe(0o777);
      const translatedCliProxy = path.join(translatedRoot, 'cli-proxy-logs');
      expect(actualFs.statSync(translatedCliProxy).isDirectory()).toBe(true);
      expect(actualFs.statSync(translatedCliProxy).mode & 0o777).toBe(0o777);
    } finally {
      (fs.lstatSync as unknown as jest.Mock).mockImplementation(actualFs.lstatSync);
      (fs.statSync as unknown as jest.Mock).mockImplementation(actualFs.statSync);
      actualFs.rmSync(translatedRoot, { recursive: true, force: true });
    }
  });

  it('does not create a translated api-proxy log dir for a daemon-only prefix', () => {
    const logPaths = resolveLogPaths(buildConfig());
    workdirSetupTestHelpers.prepareLogDirectories(logPaths, '/host');

    expect(fs.existsSync(logPaths.apiProxyLogs)).toBe(true);
    expect(fs.existsSync(path.join('/host', logPaths.apiProxyLogs))).toBe(false);
  });
});

describe('prepareChrootHomeMounts (sub-function)', () => {
  const fixture = setupWorkdirFixture();
  const { buildConfig } = fixture;

  it('prepares tool sources only under the private home', () => {
    const home = path.join(fixture.tempDir, 'private-home');
    fs.mkdirSync(home, { mode: 0o700 });
    workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig({ homeDir: home }));
    expect(fs.statSync(path.join(home, '.config')).isDirectory()).toBe(true);
    expect(fs.existsSync(path.join(fixture.tempDir, '.config'))).toBe(false);
  });

  it('reports the home path and root-squash when tool directory creation is denied', () => {
    const mkdir = fs.mkdirSync as jest.Mock;
    const original = mkdir.getMockImplementation()!;
    mkdir.mockImplementation((target: fs.PathLike, ...args: unknown[]) => {
      if (String(target).endsWith('/.config')) {
        throw Object.assign(new Error(`EACCES: ${target}`), { code: 'EACCES' });
      }
      return original(target, ...args);
    });
    try {
      expect(() => workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig()))
        .toThrow(/Cannot prepare agent home.*root-squash.*--home/);
    } finally {
      mkdir.mockImplementation(original);
    }
  });

  it('creates chroot home directory without touching log directories', () => {
    const config = buildConfig();
    const logPaths = resolveLogPaths(config);
    workdirSetupTestHelpers.prepareChrootHomeMounts(config);

    expect(fs.existsSync(`${fixture.tempDir}-chroot-home`)).toBe(true);
    // log directories must NOT have been created
    expect(fs.existsSync(logPaths.agentLogs)).toBe(false);
    expect(fs.existsSync(logPaths.sessionState)).toBe(false);
    expect(fs.existsSync(logPaths.squidLogs)).toBe(false);
    expect(fs.existsSync(logPaths.apiProxyLogs)).toBe(false);
    expect(fs.existsSync(logPaths.cliProxyLogs)).toBe(false);
  });

  it('uses the caller’s primary GID for chroot home and nested mountpoints', () => {
    (getSafeHostGid as jest.Mock).mockReturnValue('986');
    try {
      workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig());

      const chrootHome = `${fixture.tempDir}-chroot-home`;
      expect(fs.fchownSync).toHaveBeenCalledWith(expect.any(Number), 1000, 986);
      expect(fs.existsSync(chrootHome)).toBe(true);
    } finally {
      (getSafeHostGid as jest.Mock).mockReturnValue('1000');
    }
  });

  it.each([false, true])('prepares runner-owned Copilot mount targets (existing .copilot: %s)', (existingCopilot) => {
    const copilotDir = path.join(fixture.tempDir, '.copilot');
    if (existingCopilot) {
      fs.mkdirSync(copilotDir, { mode: 0o700 });
    }

    (getSafeHostGid as jest.Mock).mockReturnValue('986');
    try {
      workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig());

      for (const name of ['session-state', 'logs']) {
        const target = path.join(copilotDir, name);
        expect(fs.statSync(target).isDirectory()).toBe(true);
        expect(fs.chownSync).toHaveBeenCalledWith(target, 1000, 986);
      }
      if (existingCopilot) {
        expect(fs.statSync(copilotDir).mode & 0o777).toBe(0o700);
        expect(fs.chownSync).not.toHaveBeenCalledWith(copilotDir, expect.anything(), expect.anything());
      }
    } finally {
      (getSafeHostGid as jest.Mock).mockReturnValue('1000');
    }
  });

  it('leaves existing Copilot mount target ownership, permissions, and contents unchanged', () => {
    const targets = ['session-state', 'logs'].map(name => path.join(fixture.tempDir, '.copilot', name));
    for (const target of targets) {
      fs.mkdirSync(target, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(target, 'existing'), 'unchanged');
    }

    workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig());

    for (const target of targets) {
      expect(fs.statSync(target).mode & 0o777).toBe(0o700);
      expect(fs.readFileSync(path.join(target, 'existing'), 'utf8')).toBe('unchanged');
      expect(fs.chownSync).not.toHaveBeenCalledWith(target, expect.anything(), expect.anything());
      expect(fs.chmodSync).not.toHaveBeenCalledWith(target, expect.anything());
    }
  });

  it.each(['session-state', 'logs'])('refuses a non-directory Copilot %s mount target', (name) => {
    const copilotDir = path.join(fixture.tempDir, '.copilot');
    const target = path.join(copilotDir, name);
    fs.mkdirSync(copilotDir);
    fs.writeFileSync(target, 'unchanged');

    expect(() => workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig()))
      .toThrow(`Expected directory but found non-directory path: ${target}`);
    expect(fs.readFileSync(target, 'utf8')).toBe('unchanged');
  });

  it('creates .gemini directory only when geminiApiKey is provided', () => {
    const geminiDir = path.join(fixture.tempDir, '.gemini');

    workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig({ geminiApiKey: 'key' }));
    expect(fs.existsSync(geminiDir)).toBe(true);

    fs.rmSync(geminiDir, { recursive: true, force: true });

    workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig());
    expect(fs.existsSync(geminiDir)).toBe(false);
  });

  it('does not stage Gemini system settings beneath the writable home', () => {
    workdirSetupTestHelpers.prepareChrootHomeMounts(
      buildConfig({ enableApiProxy: true, geminiApiKey: 'key' }),
    );
    expect(fs.existsSync(path.join(`${fixture.tempDir}-chroot-home`, '.awf'))).toBe(false);
  });

  it('refuses existing symlinked nested home tool paths', () => {
    const sandboxState = path.join(fixture.tempDir, '.local', 'state', 'sandboxes');
    const localBin = path.join(fixture.tempDir, '.local', 'bin');
    fs.mkdirSync(sandboxState, { recursive: true });
    fs.symlinkSync(sandboxState, localBin);

    expect(() => workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig()))
      .toThrow(`Refusing to use symlink as directory: ${localBin}`);
  });

  // Regression: on GitHub-hosted runners the workspace lives under $HOME, so
  // its /host-prefixed bind lands inside the chroot home. Docker used to create
  // those parents, but filesystem.allowWrite narrows the chroot home bind to
  // read-only and runc then fails container init with EROFS.
  describe('workspace mountpoint', () => {
    const originalWorkspace = process.env.GITHUB_WORKSPACE;

    afterEach(() => {
      if (originalWorkspace === undefined) delete process.env.GITHUB_WORKSPACE;
      else process.env.GITHUB_WORKSPACE = originalWorkspace;
    });

    it('prepares it inside the chroot home when the workspace is under $HOME', () => {
      const workspace = path.join(fixture.tempDir, 'work', 'gh-aw-firewall', 'gh-aw-firewall');
      process.env.GITHUB_WORKSPACE = workspace;

      workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig());

      const chrootHome = `${fixture.tempDir}-chroot-home`;
      expect(fs.existsSync(path.join(chrootHome, 'work'))).toBe(true);
      expect(
        fs.existsSync(path.join(chrootHome, 'work', 'gh-aw-firewall', 'gh-aw-firewall')),
      ).toBe(true);
    });

    it('leaves the chroot home alone when the workspace is outside $HOME', () => {
      process.env.GITHUB_WORKSPACE = path.join(fixture.tempDir, '..', 'elsewhere', 'workspace');

      workdirSetupTestHelpers.prepareChrootHomeMounts(buildConfig());

      expect(fs.existsSync(path.join(`${fixture.tempDir}-chroot-home`, 'elsewhere'))).toBe(false);
      expect(fs.existsSync(path.join(`${fixture.tempDir}-chroot-home`, 'workspace'))).toBe(false);
    });
  });
});

describe('ensureDirectory EACCES diagnostic', () => {
  const fixture = setupWorkdirFixture({ cleanupChrootHome: false });

  it('throws a diagnostic error naming the nearest existing ancestor as blocker', () => {
    const parentDir = path.join(fixture.tempDir, 'stale-parent');
    const targetDir = path.join(parentDir, 'new-child');
    actualFs.mkdirSync(parentDir, { recursive: true });

    const eacces = Object.assign(
      new Error(`EACCES: permission denied, mkdir '${targetDir}'`),
      { code: 'EACCES' }
    );
    (fs.mkdirSync as jest.Mock).mockImplementationOnce(() => { throw eacces; });
    (fs.accessSync as jest.Mock).mockImplementationOnce(() => { throw new Error('EACCES'); });

    expect(() => workdirSetupTestHelpers.ensureDirectory(targetDir)).toThrow(
      new RegExp(`Blocked by: .*stale-parent`)
    );
  });

  it('falls back to nearest existing ancestor when no ancestor fails the access check', () => {
    const parentDir = path.join(fixture.tempDir, 'existing-parent');
    const targetDir = path.join(parentDir, 'new-child');
    actualFs.mkdirSync(parentDir, { recursive: true });

    const eacces = Object.assign(
      new Error(`EACCES: permission denied, mkdir '${targetDir}'`),
      { code: 'EACCES' }
    );
    (fs.mkdirSync as jest.Mock).mockImplementationOnce(() => { throw eacces; });
    // Mock accessSync to always pass so no ancestor fails the check and the code
    // falls back to the nearest existing ancestor. Without this, system directories
    // (e.g. /var/folders on macOS) may fail W_OK|X_OK and become the blocker.
    (fs.accessSync as jest.Mock).mockImplementation(() => undefined);

    expect(() => workdirSetupTestHelpers.ensureDirectory(targetDir)).toThrow(
      new RegExp(`Blocked by: .*existing-parent`)
    );
  });

  it('reports the first ancestor that fails the access check, not the nearest existing ancestor', () => {
    const grandparentDir = path.join(fixture.tempDir, 'grandparent');
    const parentDir = path.join(grandparentDir, 'parent');
    const targetDir = path.join(parentDir, 'new-child');
    actualFs.mkdirSync(parentDir, { recursive: true });

    const eacces = Object.assign(
      new Error(`EACCES: permission denied, mkdir '${targetDir}'`),
      { code: 'EACCES' }
    );
    (fs.mkdirSync as jest.Mock).mockImplementationOnce(() => { throw eacces; });
    // parentDir exists and passes the access check; grandparentDir exists but fails it.
    (fs.accessSync as jest.Mock).mockImplementation((p: string, mode: number) => {
      if (p === grandparentDir) {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      }
      return actualFs.accessSync(p, mode);
    });

    try {
      expect(() => workdirSetupTestHelpers.ensureDirectory(targetDir)).toThrow(
        new RegExp(`Blocked by: .*grandparent`)
      );
    } finally {
      (fs.accessSync as jest.Mock).mockImplementation(
        (...args: Parameters<typeof actualFs.accessSync>) => actualFs.accessSync(...args)
      );
    }
  });

  it('falls back to dirPath in Blocked by when no existing ancestor is found', () => {
    const targetDir = path.join(fixture.tempDir, 'deep', 'nonexistent', 'dir');

    const eacces = Object.assign(
      new Error(`EACCES: permission denied, mkdir '${targetDir}'`),
      { code: 'EACCES' }
    );
    (fs.mkdirSync as jest.Mock).mockImplementationOnce(() => { throw eacces; });
    (fs.existsSync as jest.Mock).mockImplementation(() => false);

    try {
      expect(() => workdirSetupTestHelpers.ensureDirectory(targetDir)).toThrow(
        new RegExp(`Blocked by: ${targetDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`)
      );
    } finally {
      (fs.existsSync as jest.Mock).mockImplementation(
        (...args: Parameters<typeof actualFs.existsSync>) => actualFs.existsSync(...args)
      );
    }
  });

  it('checks W_OK | X_OK when probing the blocking ancestor', () => {
    const parentDir = path.join(fixture.tempDir, 'stale-parent');
    const targetDir = path.join(parentDir, 'new-child');
    actualFs.mkdirSync(parentDir, { recursive: true });

    const eacces = Object.assign(
      new Error(`EACCES: permission denied, mkdir '${targetDir}'`),
      { code: 'EACCES' }
    );
    (fs.mkdirSync as jest.Mock).mockImplementationOnce(() => { throw eacces; });

    expect(() => workdirSetupTestHelpers.ensureDirectory(targetDir)).toThrow(/EACCES/);
    expect(fs.accessSync as jest.Mock).toHaveBeenCalledWith(
      expect.any(String),
      actualFs.constants.W_OK | actualFs.constants.X_OK
    );
  });

  it('rethrows non-EACCES errors from mkdirSync unchanged', () => {
    const targetDir = path.join(fixture.tempDir, 'some-dir');
    const enoent = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    (fs.mkdirSync as jest.Mock).mockImplementationOnce(() => { throw enoent; });

    expect(() => workdirSetupTestHelpers.ensureDirectory(targetDir)).toThrow(enoent);
  });
});
