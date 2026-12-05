import * as fs from 'fs';
import * as path from 'path';
import { resolveRunnerVisibleHostPath } from './services/host-path-prefix';

function resolveAgentRuntimeStartFile(workDir: string, proxyLogsDir?: string, dockerHostPathPrefix?: string): string {
  const logsDir = path.join(proxyLogsDir || workDir, 'api-proxy-logs');
  return path.join(resolveRunnerVisibleHostPath(logsDir, dockerHostPathPrefix), 'agent-runtime', 'host-started-at-ms');
}

export function ensureAgentRuntimeStartMarker(
  workDir: string,
  proxyLogsDir: string | undefined,
  startedAtMs: number,
  dockerHostPathPrefix?: string,
): number | undefined {
  const markerPath = resolveAgentRuntimeStartFile(workDir, proxyLogsDir, dockerHostPathPrefix);
  const markerDir = path.dirname(markerPath);
  let directoryDescriptor: number | undefined;
  try {
    fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    directoryDescriptor = fs.openSync(markerDir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
    if (fs.fstatSync(directoryDescriptor).uid !== process.geteuid?.()) return undefined;
    fs.fchmodSync(directoryDescriptor, 0o700);
    // Pin the directory across all file operations even if its parent is writable.
    const pinnedMarkerPath = path.join('/proc/self/fd', String(directoryDescriptor), 'host-started-at-ms');
    // Replace any stale marker without following a symlink or trusting its value.
    try {
      fs.unlinkSync(pinnedMarkerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const fileDescriptor = fs.openSync(
      pinnedMarkerPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fs.writeSync(fileDescriptor, `${startedAtMs}\n`);
      fs.fchmodSync(fileDescriptor, 0o444);
    } finally {
      fs.closeSync(fileDescriptor);
    }
    fs.fchmodSync(directoryDescriptor, 0o755);
    return startedAtMs;
  } catch {
    return undefined;
  } finally {
    if (directoryDescriptor !== undefined) fs.closeSync(directoryDescriptor);
  }
}
