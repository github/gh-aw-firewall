import type { AwfFileConfig } from '../config-file';

export function mapLoggingConfig(config: AwfFileConfig['logging']): Record<string, unknown> {
  return {
    logLevel: config?.logLevel,
    diagnosticLogs: config?.diagnosticLogs,
    auditDir: config?.auditDir,
    proxyLogsDir: config?.proxyLogsDir,
    sessionStateDir: config?.sessionStateDir,
  };
}
