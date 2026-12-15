import { DockerComposeConfig, WrapperConfig } from '../types';
import {
  ENCLAVE_AGENT_EGRESS_NETWORK,
  ENCLAVE_AGENT_NETWORK,
  ENCLAVE_AGENT_SUBNET,
  ENCLAVE_MCP_CONTROL_NETWORK,
} from '../enclave/network';
import { ROUTING_NETWORK_NAME } from '../services/router-service';
import { getActiveTestcontainersRun } from '../enclave/testcontainers-lifecycle';

interface FeatureNetwork {
  enabled: (config: WrapperConfig) => boolean;
  name: string;
  build: () => DockerComposeConfig['networks'][string];
}

const enclaveAgentEnabled = (config: WrapperConfig): boolean =>
  !!(config.enclaves?.enabled && config.enclaves.executors.agent.enabled);

const featureNetworks: FeatureNetwork[] = [
  {
    enabled: enclaveAgentEnabled,
    name: ENCLAVE_AGENT_NETWORK,
    // Dedicated internal bridge. The enclave launcher needs a fixed name,
    // independent of the Compose project prefix.
    build: () => ({
      name: ENCLAVE_AGENT_NETWORK,
      driver: 'bridge',
      internal: true,
      ipam: { config: [{ subnet: ENCLAVE_AGENT_SUBNET }] },
    }),
  },
  {
    enabled: enclaveAgentEnabled,
    name: ENCLAVE_AGENT_EGRESS_NETWORK,
    // Only the dedicated credential sidecar joins this egress bridge.
    build: () => ({
      name: ENCLAVE_AGENT_EGRESS_NETWORK,
      driver: 'bridge',
    }),
  },
  {
    enabled: config => !!(config.enclaves?.enabled && !config.enclaves.testcontainers?.enabled),
    name: ENCLAVE_MCP_CONTROL_NETWORK,
    build: () => ({
      name: ENCLAVE_MCP_CONTROL_NETWORK,
      driver: 'bridge',
      internal: true,
    }),
  },
  {
    enabled: config => !!(config.experimentalModelRouting === true && config.modelRouting && config.modelRoutingBootstrap),
    name: ROUTING_NETWORK_NAME,
    build: () => ({
      name: ROUTING_NETWORK_NAME,
      driver: 'bridge',
      internal: true,
    }),
  },
];

export function registerFeatureNetworks(config: WrapperConfig, compose: DockerComposeConfig): void {
  for (const feature of featureNetworks) {
    if (feature.enabled(config)) {
      compose.networks[feature.name] = feature.build();
    }
  }
  const activeTc = config.enclaves?.testcontainers?.enabled
    ? getActiveTestcontainersRun(config.workDir)
    : undefined;
  if (activeTc) {
    compose.networks[activeTc.networkName] = {
      name: activeTc.networkName,
      external: true,
    };
  }
}
