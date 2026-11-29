import * as path from 'path';
import { DockerComposeConfig, WrapperConfig } from './types';
import { SslConfig } from './host-env';
import { resolveLogPaths } from './log-paths';
import { configurePrivateHostSocketIsolation } from './private-host-sockets';
import { redactComposeServiceEnvironment } from './compose-sanitizer';
import { isolateTrustedServiceEnvironment } from './trusted-service';
import { assembleOptionalServices } from './services/optional-services';
import { buildComposeNetworks } from './compose-network';
import { filterComposeCapDrop } from './capability-filter';
import { buildBaseServices, resolveComposeImageConfig } from './compose-generator/base-services';
import { registerFeatureNetworks } from './compose-generator/feature-networks';
import { publishMicrovmApiProxyPorts } from './compose-generator/microvm-ports';

/**
 * Generates Docker Compose configuration
 * Note: Uses external network 'awf-net' created by host-iptables setup
 */
export function generateDockerCompose(
  config: WrapperConfig,
  networkConfig: { subnet: string; squidIp: string; agentIp: string; proxyIp?: string; dohProxyIp?: string; cliProxyIp?: string },
  sslConfig?: SslConfig,
  squidConfigContent?: string,
  options: {
    effectiveHome?: string;
    pathExists?: (candidate: string) => boolean;
    prepareNestedMountpoints?: (
      volumes: string[],
      uid: number,
      gid: number,
      localSourceResolver: (source: string) => string | undefined,
    ) => string[];
  } = {},
): DockerComposeConfig {
  const projectRoot = path.join(__dirname, '..');
  const imageConfig = resolveComposeImageConfig(config, projectRoot);
  const logPaths = resolveLogPaths(config);

  // The directory is created by prepareWorkDirectories (workdir-setup.ts)
  // during Phase 2 of writeConfigs, before generateDockerCompose is called.
  // Here we only derive the path so it can be forwarded into optional service assembly.
  const initSignalDir = path.join(config.workDir, 'init-signal');

  const { services, squidService, agentService, agentVolumes, environment, effectiveHome, includeAgent } = buildBaseServices({
    config,
    networkConfig,
    sslConfig,
    squidConfigContent,
    imageConfig,
    logPaths,
    initSignalDir,
    options,
  });

  const { namedVolumes } = assembleOptionalServices({
    services,
    agentService,
    agentVolumes,
    environment,
    includeComposeAgent: includeAgent,
    config,
    networkConfig,
    imageConfig,
    logPaths,
    initSignalDir,
    effectiveHome,
  });
  isolateTrustedServiceEnvironment(config, environment);
  publishMicrovmApiProxyPorts(config, services);

  const compose = buildComposeNetworks({
    services,
    squidService,
    agentService,
    networkIsolation: !!config.networkIsolation,
    networkConfig,
    namedVolumes,
  });
  registerFeatureNetworks(config, compose);
  if (includeAgent) configurePrivateHostSocketIsolation(config, agentService);
  return filterComposeCapDrop(compose);
}

/**
 * Redacts environment values by default from a Docker Compose config for audit logging.
 *
 * @param compose - Compose config to redact (not mutated).
 */
export function redactDockerComposeSecrets(compose: DockerComposeConfig): DockerComposeConfig {
  const redacted = JSON.parse(JSON.stringify(compose)) as DockerComposeConfig;

  for (const service of Object.values(redacted.services)) {
    redactComposeServiceEnvironment(service);
  }

  return redacted;
}
