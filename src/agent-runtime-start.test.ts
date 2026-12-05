import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  ensureAgentRuntimeStartMarker,
} from './agent-runtime-start';

describe('agent runtime start marker', () => {
  let workDir: string;

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-agent-runtime-'));
  });

  afterEach(() => {
    const markerDir = path.join(workDir, 'api-proxy-logs', 'agent-runtime');
    if (fs.existsSync(markerDir)) {
      const markerPath = path.join(markerDir, 'host-started-at-ms');
      if (fs.existsSync(markerPath)) fs.chmodSync(markerPath, 0o644);
      fs.chmodSync(markerDir, 0o755);
    }
    const customMarkerDir = path.join(workDir, 'external-logs', 'api-proxy-logs', 'agent-runtime');
    if (fs.existsSync(customMarkerDir)) {
      const markerPath = path.join(customMarkerDir, 'host-started-at-ms');
      if (fs.existsSync(markerPath)) fs.chmodSync(markerPath, 0o644);
      fs.chmodSync(customMarkerDir, 0o755);
    }
    fs.rmSync(workDir, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it('publishes the supplied host start and replaces a stale marker', () => {
    const startedAtMs = 1_700_000_000_000;
    const openSync = jest.spyOn(fs, 'openSync');
    const markerPath = path.join(workDir, 'api-proxy-logs', 'agent-runtime', 'host-started-at-ms');

    expect(ensureAgentRuntimeStartMarker(workDir, undefined, startedAtMs)).toBe(startedAtMs);
    expect(openSync).toHaveBeenCalledWith(
      expect.stringMatching(/^\/proc\/self\/fd\/\d+\/host-started-at-ms$/),
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    expect(ensureAgentRuntimeStartMarker(workDir, undefined, startedAtMs + 1_000)).toBe(startedAtMs + 1_000);
    expect(fs.readFileSync(markerPath, 'utf8').trim()).toBe(String(startedAtMs + 1_000));
    expect(fs.statSync(markerPath).mode & 0o777).toBe(0o444);
    expect(fs.statSync(path.dirname(markerPath)).mode & 0o777).toBe(0o755);
  });

  it('uses the configured proxy log root for shared marker storage', () => {
    const proxyLogsDir = path.join(workDir, 'external-logs');

    expect(ensureAgentRuntimeStartMarker(workDir, proxyLogsDir, 1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(fs.existsSync(path.join(proxyLogsDir, 'api-proxy-logs', 'agent-runtime', 'host-started-at-ms'))).toBe(true);
  });

  it('uses the runner-visible log root for a shared host prefix', () => {
    const proxyLogsDir = workDir.slice('/tmp'.length);
    expect(ensureAgentRuntimeStartMarker(workDir, proxyLogsDir, 1_700_000_000_000, '/tmp')).toBe(1_700_000_000_000);
    expect(fs.readFileSync(path.join(workDir, 'api-proxy-logs', 'agent-runtime', 'host-started-at-ms'), 'utf8'))
      .toBe('1700000000000\n');
    expect(ensureAgentRuntimeStartMarker(workDir, undefined, 1_700_000_000_001, '/tmp/gh-aw')).toBe(1_700_000_000_001);
  });

  it('replaces a marker symlink without writing to its target', () => {
    const markerDir = path.join(workDir, 'api-proxy-logs', 'agent-runtime');
    const target = path.join(workDir, 'target');
    fs.mkdirSync(markerDir, { recursive: true });
    fs.writeFileSync(target, 'unchanged');
    fs.symlinkSync(target, path.join(markerDir, 'host-started-at-ms'));

    expect(ensureAgentRuntimeStartMarker(workDir, undefined, 1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(fs.readFileSync(target, 'utf8')).toBe('unchanged');
  });

  it('does not follow a symlinked marker directory', () => {
    const logDir = path.join(workDir, 'api-proxy-logs');
    const target = path.join(workDir, 'target-dir');
    fs.mkdirSync(logDir);
    fs.mkdirSync(target, { mode: 0o755 });
    fs.symlinkSync(target, path.join(logDir, 'agent-runtime'));

    expect(ensureAgentRuntimeStartMarker(workDir, undefined, 1_700_000_000_000)).toBeUndefined();
    expect(fs.readdirSync(target)).toEqual([]);
    expect(fs.statSync(target).mode & 0o777).toBe(0o755);
  });

  it('refuses a marker directory owned by another user', () => {
    const markerDir = path.join(workDir, 'api-proxy-logs', 'agent-runtime');
    fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    jest.spyOn(process, 'geteuid').mockReturnValue((process.geteuid?.() ?? 0) + 1);

    expect(ensureAgentRuntimeStartMarker(workDir, undefined, 1_700_000_000_000)).toBeUndefined();
    expect(fs.readdirSync(markerDir)).toEqual([]);
    expect(fs.statSync(markerDir).mode & 0o777).toBe(0o700);
  });

  it('pins the directory if it is replaced with a symlink during publication', () => {
    const logDir = path.join(workDir, 'api-proxy-logs');
    const markerDir = path.join(logDir, 'agent-runtime');
    const movedDir = path.join(workDir, 'moved-runtime');
    const target = path.join(workDir, 'target-dir');
    fs.mkdirSync(logDir);
    fs.mkdirSync(target, { mode: 0o700 });
    const fchmod = fs.fchmodSync;
    let replaced = false;
    jest.spyOn(fs, 'fchmodSync').mockImplementation((fd, mode) => {
      if (!replaced) {
        replaced = true;
        fs.renameSync(markerDir, movedDir);
        fs.symlinkSync(target, markerDir);
      }
      return fchmod(fd, mode);
    });

    expect(ensureAgentRuntimeStartMarker(workDir, undefined, 1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(fs.statSync(target).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(target)).toEqual([]);
    expect(fs.readFileSync(path.join(movedDir, 'host-started-at-ms'), 'utf8')).toBe('1700000000000\n');
    fs.unlinkSync(markerDir);
  });
});
