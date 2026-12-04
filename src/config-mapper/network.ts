import type { AwfFileConfig } from '../config-file';

function joinComma(value: string[] | undefined): string | undefined {
  // Empty arrays intentionally map to undefined so they don't override defaults with "".
  if (!value || value.length === 0) return undefined;
  return value.join(',');
}

export function mapNetworkConfig(config: AwfFileConfig['network']): Record<string, unknown> {
  return {
    allowDomains: joinComma(config?.allowDomains),
    blockDomains: joinComma(config?.blockDomains),
    dnsServers: joinComma(config?.dnsServers),
    networkSubnet: config?.subnet,
    upstreamProxy: config?.upstreamProxy,
    networkIsolation: config?.isolation,
    verifySbxEgress: config?.verifySbxEgress,
    topologyAttach: config?.topologyAttach,
  };
}
