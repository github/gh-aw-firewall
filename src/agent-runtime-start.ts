import * as fs from 'fs';
import * as path from 'path';

function resolveAgentRuntimeStartFile(workDir: string, proxyLogsDir?: string): string {
  return path.join(proxyLogsDir || workDir, 'api-proxy-logs', 'agent-runtime', 'host-started-at-ms');
}

export function ensureAgentRuntimeStartMarker(
  workDir: string,
  proxyLogsDir: string | undefined,
  startedAtMs: number,
): number | undefined {
  const markerPath = resolveAgentRuntimeStartFile(workDir, proxyLogsDir);
  const markerDir = path.dirname(markerPath);
  let fileDescriptor: number | undefined;
  try {
    fs.mkdirSync(markerDir, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(markerDir).isDirectory()) return undefined;
    fs.chmodSync(markerDir, 0o700);
    // Replace any stale marker without following a symlink or trusting its value.
    try {
      fs.unlinkSync(markerPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    fileDescriptor = fs.openSync(
      markerPath,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fs.writeSync(fileDescriptor, `${startedAtMs}\n`);
      fs.fchmodSync(fileDescriptor, 0o444);
    } finally {
      const openedFileDescriptor = fileDescriptor;
      fileDescriptor = undefined;
      fs.closeSync(openedFileDescriptor);
    }
    fs.chmodSync(markerDir, 0o755);
    return startedAtMs;
  } catch {
    return undefined;
  }
}
