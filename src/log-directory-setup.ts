import { LogPaths } from './log-paths';
import { prepareHostOwnedDirectories } from './log-directories/host-owned';
import { prepareSquidLogs } from './log-directories/squid-logs';
import { prepareProxyLogs } from './log-directories/proxy-logs';
import { prepareMcpLogs } from './log-directories/mcp-logs';

export { MCP_LOGS_MAX_AGE_MS, pruneStaleMcpLogDirs } from './log-directories/mcp-logs';

/**
 * Creates all log and session-state directories required before container
 * startup, setting ownership and permissions for the respective service users.
 */
export function prepareLogDirectories(logPaths: LogPaths, dockerHostPathPrefix?: string): void {
  prepareHostOwnedDirectories(logPaths);
  prepareSquidLogs(logPaths);
  prepareProxyLogs(logPaths, dockerHostPathPrefix);
  prepareMcpLogs();
}
