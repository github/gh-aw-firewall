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
      markerPath,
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
});
