import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger';
import { ensureDirectory } from '../fs-utils';

export const MCP_LOGS_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24 hours

export function pruneStaleMcpLogDirs(mcpLogsDir: string): void {
  try {
    const entries = fs.readdirSync(mcpLogsDir, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(mcpLogsDir, entry.name);
      try {
        const stat = fs.statSync(dirPath);
        if (now - stat.mtimeMs > MCP_LOGS_MAX_AGE_MS) {
          fs.rmSync(dirPath, { recursive: true, force: true });
          logger.debug(`Pruned stale MCP log directory: ${dirPath}`);
        }
      } catch {
        // Skip entries we can't stat or remove (owned by another user, etc.)
      }
    }
  } catch {
    // Best-effort: if we can't read the directory, skip pruning silently
  }
}

export function prepareMcpLogs(): void {
  // Create /tmp/gh-aw/mcp-logs directory
  // This directory exists on the HOST for MCP gateway to write logs
  // Inside the AWF container, it's hidden via tmpfs mount (see generateDockerCompose)
  // Uses mode 0o777 to allow GitHub Actions workflows and MCP gateway to create subdirectories
  // even when AWF runs as root (e.g., sudo awf)
  const mcpLogsDir = '/tmp/gh-aw/mcp-logs';
  if (ensureDirectory(mcpLogsDir, { mode: 0o777 })) {
    // Explicitly set permissions to 0o777 (not affected by umask)
    fs.chmodSync(mcpLogsDir, 0o777);
    logger.debug(`MCP logs directory created at: ${mcpLogsDir}`);
  } else {
    // Best-effort permission fix if directory already exists (e.g., created by MCP gateway
    // or a previous run). May fail with EPERM if owned by a different user.
    try {
      fs.chmodSync(mcpLogsDir, 0o777);
      logger.debug(`MCP logs directory permissions fixed at: ${mcpLogsDir}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EROFS') {
        throw error;
      }
      logger.debug(`MCP logs directory already exists at: ${mcpLogsDir} (chmod skipped: ${code})`);
    }
  }

  // Prune stale MCP log subdirectories to prevent unbounded growth on persistent
  // runners. Each AWF run or MCP gateway session creates timestamped subdirs;
  // without pruning these accumulate indefinitely since mcpLogsDir lives outside
  // workDir and is not cleaned up by removeWorkDirectories().
  pruneStaleMcpLogDirs(mcpLogsDir);
}
