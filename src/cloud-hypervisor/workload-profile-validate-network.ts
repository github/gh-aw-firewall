import { isIP } from 'net';
import {
  ENCLAVE_AGENT_API_PROXY_IP,
  ENCLAVE_AGENT_GITHUB_MCP_IP,
  ENCLAVE_GITHUB_MCP_PORT,
} from '../enclave/network';
import type { CloudHypervisorEnclaveAgentNetworkProfile, CloudHypervisorPrimaryNetworkProfile } from './workload-profile-types';
import { assertClosedObject } from './workload-profile-validation-utils';

const SAFE_INTERFACE = /^[A-Za-z0-9_.-]{1,15}$/;

export function validatePrimaryNetwork(network: CloudHypervisorPrimaryNetworkProfile): void {
  assertClosedObject(network, [
    'mode',
    'infrastructureBridge',
    'enableApiProxy',
    'apiProxyIp',
    'controlPeer',
    'controlPeers',
    'hostAliases',
  ], 'primary network profile');
  if (!network.infrastructureBridge) {
    throw new Error(
      'Cloud Hypervisor network configuration is required; refusing to launch an unfiltered microVM',
    );
  }
  if (!SAFE_INTERFACE.test(network.infrastructureBridge)) {
    throw new Error(
      `Unsafe Cloud Hypervisor primary infrastructure bridge: ${network.infrastructureBridge}`,
    );
  }
  if (network.apiProxyIp) validateIp(network.apiProxyIp, 'primary API proxy');
  for (const peer of [
    ...(network.controlPeer ? [network.controlPeer] : []),
    ...(network.controlPeers ?? []),
  ]) {
    assertClosedObject(peer, ['ip', 'ports'], 'control peer');
    validateIp(peer.ip, 'control peer');
    if (!Array.isArray(peer.ports) || peer.ports.length === 0) {
      throw new Error('Cloud Hypervisor control peer must specify at least one port');
    }
    for (const port of peer.ports) validateEndpoint({ ip: peer.ip, port }, 'control peer');
  }
  for (const [alias, ip] of Object.entries(network.hostAliases ?? {})) {
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,252}$/.test(alias)) {
      throw new Error(`Unsafe Cloud Hypervisor host alias: ${alias}`);
    }
    validateIp(ip, `host alias "${alias}"`);
  }
}

export function validateAgentEnclaveNetwork(network: CloudHypervisorEnclaveAgentNetworkProfile): void {
  assertClosedObject(
    network,
    ['mode', 'apiProxy', 'githubDataPlane'],
    'agent-enclave network profile',
  );
  assertClosedObject(
    network.apiProxy,
    ['ip', 'engine', 'profile'],
    'dedicated API proxy',
  );
  validateIp(network.apiProxy.ip, 'dedicated API proxy');
  if (
    network.apiProxy.ip !== ENCLAVE_AGENT_API_PROXY_IP ||
    !['copilot', 'claude', 'codex', 'gemini'].includes(network.apiProxy.engine) ||
    !['openai', 'anthropic'].includes(network.apiProxy.profile)
  ) {
    throw new Error('Cloud Hypervisor agent-enclave requires a supported dedicated API proxy engine profile');
  }
  if (network.githubDataPlane) {
    validateEndpoint(network.githubDataPlane, 'GitHub data plane');
    if (
      network.githubDataPlane.ip !== ENCLAVE_AGENT_GITHUB_MCP_IP ||
      network.githubDataPlane.port !== ENCLAVE_GITHUB_MCP_PORT
    ) {
      throw new Error('Cloud Hypervisor agent-enclave requires the compiler-owned GitHub data plane');
    }
  }
}

function validateEndpoint(
  endpoint: { readonly ip: string; readonly port: number },
  label: string,
): void {
  assertClosedObject(endpoint, ['ip', 'port'], label);
  validateIp(endpoint.ip, label);
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65_535) {
    throw new Error(`Cloud Hypervisor ${label} port must be in 1-65535`);
  }
}

function validateIp(ip: string, label: string): void {
  if (isIP(ip) !== 4) {
    throw new Error(`Cloud Hypervisor ${label} must be an IPv4 address: ${ip}`);
  }
}
