import type { AwfFileConfig } from '../config-file';

function joinPorts(value: string[] | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(',') : value;
}

export function mapSecurityConfig(config: AwfFileConfig['security']): Record<string, unknown> {
  return {
    sslBump: config?.sslBump,
    legacySecurity: config?.legacySecurity ??
      (config?.securityMode === 'compat' ? true : undefined),
    enableDlp: config?.enableDlp,
    enableHostAccess: config?.enableHostAccess,
    allowHostPorts: joinPorts(config?.allowHostPorts),
    allowHostServicePorts: joinPorts(config?.allowHostServicePorts),
    difcProxyHost: config?.difcProxy?.host,
    difcProxyCaCert: config?.difcProxy?.caCert,
  };
}
