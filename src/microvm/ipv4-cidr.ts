import {
  AGENT_IP,
  API_PROXY_IP,
  CLI_PROXY_IP,
  DOH_PROXY_IP,
  HOST_GATEWAY,
  NETWORK_SUBNET,
  SQUID_IP,
} from '../config/network-policy';
import {
  ENCLAVE_AGENT_API_PROXY_IP,
  ENCLAVE_AGENT_GITHUB_MCP_IP,
  ENCLAVE_AGENT_SUBNET,
} from '../enclave/network';
import type { MicrovmNetworkPlanOptions } from './network-types';

export function cidrsOverlap(first: string, second: string): boolean {
  const [firstIp, firstPrefixRaw] = first.split('/');
  const [secondIp, secondPrefixRaw] = second.split('/');
  const firstPrefix = Number(firstPrefixRaw);
  const secondPrefix = Number(secondPrefixRaw);
  if (!isIpv4(firstIp) || !isIpv4(secondIp)) return false;
  if (!Number.isInteger(firstPrefix) || !Number.isInteger(secondPrefix)) return false;
  const prefix = Math.min(firstPrefix, secondPrefix);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (ipv4ToInteger(firstIp) & mask) === (ipv4ToInteger(secondIp) & mask);
}

function isIpv4(value: string): boolean {
  const octets = value.split('.');
  return octets.length === 4 && octets.every((octet) => (
    /^\d{1,3}$/.test(octet) && Number(octet) <= 255
  ));
}

function ipv4ToInteger(ip: string): number {
  return ip.split('.').reduce(
    (value, octet) => ((value << 8) | Number(octet)) >>> 0,
    0,
  );
}

export function chooseInfrastructureIp(
  options: MicrovmNetworkPlanOptions,
  reserved: ReadonlySet<string>,
  live: ReadonlySet<string>,
): string {
  const subnet = options.enclaveAgent ? ENCLAVE_AGENT_SUBNET : NETWORK_SUBNET;
  const [networkIp, rawPrefix] = subnet.split('/');
  const prefix = Number(rawPrefix);
  if (prefix !== 24) {
    throw new Error(`Unsupported microVM infrastructure subnet: ${subnet}`);
  }
  const base = ipv4ToInteger(networkIp);
  const unavailable = new Set([
    HOST_GATEWAY,
    SQUID_IP,
    API_PROXY_IP,
    DOH_PROXY_IP,
    CLI_PROXY_IP,
    ...(options.enclaveAgent
      ? ['172.31.0.1', ENCLAVE_AGENT_API_PROXY_IP, ENCLAVE_AGENT_GITHUB_MCP_IP]
      : []),
    ...reserved,
    ...live,
    ...(options.controlPeer ? [options.controlPeer.ip] : []),
    ...(options.controlPeers ?? []).map((peer) => peer.ip),
  ]);
  const preferredOffset = options.enclaveAgent ? 20 : Number(AGENT_IP.split('.')[3]);
  for (let attempt = 0; attempt < 253; attempt += 1) {
    const offset = 2 + ((preferredOffset - 2 + attempt) % 253);
    const candidate = integerToIpv4(base + offset);
    if (!unavailable.has(candidate)) return candidate;
  }
  throw new Error(`No unused microVM infrastructure address is available on ${subnet}`);
}

function integerToIpv4(value: number): string {
  const normalized = value >>> 0;
  return [
    normalized >>> 24,
    (normalized >>> 16) & 0xff,
    (normalized >>> 8) & 0xff,
    normalized & 0xff,
  ].join('.');
}
