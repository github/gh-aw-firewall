import { DockerComposeConfig, WrapperConfig } from '../types';
import { runtimeUsesComposeAgent } from '../container-runtime';
import { API_PROXY_PORTS } from '../types/ports';
import { EXTERNAL_BRIDGE_NAME } from '../config/network-policy';

/**
 * Publishes API proxy ports so an externally launched microVM can reach them
 * through its host gateway rather than Docker-internal IPs.
 */
export function publishMicrovmApiProxyPorts(
  config: WrapperConfig,
  services: DockerComposeConfig['services'],
): void {
  if (runtimeUsesComposeAgent(config.containerRuntime) ||
      config.containerRuntime === 'cloud-hypervisor' || !services['api-proxy']) return;

  const proxyService = services['api-proxy'];
  if (!proxyService.ports) {
    proxyService.ports = [];
  }
  for (const port of Object.values(API_PROXY_PORTS)) {
    proxyService.ports.push(`${port}:${port}`);
  }
  // Attach to the external bridge so published ports remain reachable when
  // the main network is internal (network-isolation mode).
  if (config.networkIsolation) {
    proxyService.networks = {
      ...(proxyService.networks || {}),
      [EXTERNAL_BRIDGE_NAME]: {},
    };
  }
}
