import { WrapperConfig } from '../types';
import { LogPaths } from '../log-paths';
import { logger } from '../logger';
import { buildIptablesInitService } from './iptables-init-service';
import { buildApiProxyService } from './api-proxy-service';
import { buildDohProxyService } from './doh-proxy-service';
import { buildCliProxyService } from './cli-proxy-service';
import { buildEnclaveMcpService } from './enclave-mcp-service';
import {
  AGENT_TESTCONTAINERS_SOCKET_PATH,
  getActiveTestcontainersRun,
} from '../enclave/testcontainers-lifecycle';
import { buildRouterService, ROUTER_SERVICE_NAME } from './router-service';
import { buildSysrootStageService } from './sysroot-service';
import { resolveDockerHostGateway } from './host-gateway';
import { runtimeUsesIptables } from '../container-runtime';
import { applyHostPathPrefixToVolumes } from './host-path-prefix';
import { filterAgentVolumesForSysroot } from './optional-service-mounts';
import { NetworkConfig, ImageBuildConfig } from './squid-service';

export interface AssembleOptionalServicesParams {
  services: Record<string, any>;
  agentService: any;
  agentVolumes: string[];
  environment: Record<string, string>;
  includeComposeAgent?: boolean;
  config: WrapperConfig;
  networkConfig: NetworkConfig;
  imageConfig: ImageBuildConfig;
  logPaths: LogPaths;
  initSignalDir: string;
  effectiveHome: string;
}

export function presetSidecarIpEnvVars(
  environment: Record<string, string>,
  config: WrapperConfig,
  networkConfig: NetworkConfig,
): void {
  if (config.enableApiProxy && networkConfig.proxyIp) {
    environment.AWF_API_PROXY_IP = networkConfig.proxyIp;
  }

  if (config.difcProxyHost && networkConfig.cliProxyIp) {
    environment.AWF_CLI_PROXY_IP = networkConfig.cliProxyIp;
  }

  if (config.networkIsolation) {
    // Tell the agent entrypoint to skip the iptables-init handshake.
    environment.AWF_NETWORK_ISOLATION = '1';
  }

  if (!runtimeUsesIptables(config.containerRuntime)) {
    // Runtimes whose network stack can't be governed by host-netns iptables
    // (e.g. gVisor's isolated netstack) have no iptables-init container, so the
    // ready-file handshake would never complete.  Tell the entrypoint to skip it.
    environment.AWF_SKIP_IPTABLES_INIT = '1';
  }
}

export function assembleSysrootService(
  params: AssembleOptionalServicesParams,
  registry: string,
  parsedTag: import('../image-tag').ParsedImageTag,
  sysrootActive: boolean,
): void {
  if (!sysrootActive) return;

  const { services, agentService, agentVolumes, config, effectiveHome } = params;

  // On split-fs ARC/DinD, the Docker daemon cannot see the runner's
  // filesystem paths. Filter out bind mounts the daemon can't resolve:
  //  - Source under workDir (runner's unshared /tmp/awf-*): daemon can't see it
  //  - Source under effectiveHome with target under /host: sysroot volume provides these
  //  - Sysroot-shadowed targets: system binaries already in the sysroot volume
  // Keep: narrow /tmp/gh-aw handoffs, /dev/null overlays, /dev and /sys
  //       (kernel VFS), workspace mounts (ARC shares workspace with daemon).
  const filteredVolumes = filterAgentVolumesForSysroot(agentVolumes, config, effectiveHome);
  agentVolumes.length = 0;
  agentVolumes.push(...filteredVolumes);

  const sysrootService = buildSysrootStageService({
    config,
    registry,
    parsedTag,
  });
  services['sysroot-stage'] = sysrootService;

  // Agent waits for sysroot copy to complete before starting
  agentService.depends_on['sysroot-stage'] = {
    condition: 'service_completed_successfully',
  };

  // Warn if tool cache is under /opt (invisible to the DinD daemon)
  const toolCachePath = config.runnerToolCachePath || process.env.RUNNER_TOOL_CACHE;
  if (!toolCachePath || toolCachePath.startsWith('/opt')) {
    logger.warn(
      'ARC/DinD: RUNNER_TOOL_CACHE is ' +
      (toolCachePath ? `under /opt (${toolCachePath})` : 'not set') +
      ', which is invisible to the DinD daemon. ' +
      'Redirect it to a shared volume path (e.g. /tmp/gh-aw/tool-cache) ' +
      'so setup-* action outputs are available inside the agent container.',
    );
  }
}

export function assembleIptablesInitService(
  params: AssembleOptionalServicesParams,
  skipIptables: boolean,
): void {
  if (skipIptables) return;

  const { services, agentService, environment, config, networkConfig, initSignalDir } = params;

  // Resolve the host-gateway IP so the init container can create NAT bypass
  // rules for host.docker.internal traffic.  The init container cannot resolve
  // this itself because Docker rejects extra_hosts on containers using
  // network_mode: service:agent.
  const hostGatewayIp = config.enableHostAccess ? resolveDockerHostGateway() : undefined;

  const iptablesInitService = buildIptablesInitService({
    agentService,
    environment,
    networkConfig,
    initSignalDir,
    dockerHostPathPrefix: config.dockerHostPathPrefix,
    hostGatewayIp,
  });
  services['iptables-init'] = iptablesInitService;
}

export function assembleApiProxyService(params: AssembleOptionalServicesParams): void {
  const { services, agentService, environment, config, networkConfig, imageConfig, logPaths } = params;
  const { apiProxyLogs: apiProxyLogsPath } = logPaths;

  if (!config.enableApiProxy || !networkConfig.proxyIp) return;

  const { service: proxyService, agentEnvAdditions } = buildApiProxyService({
    config,
    networkConfig,
    apiProxyLogsPath,
    imageConfig,
  });

  services['api-proxy'] = proxyService;
  Object.assign(environment, agentEnvAdditions);
  agentService.depends_on['api-proxy'] = {
    condition: 'service_healthy',
  };
}

export function assembleRouterService(params: AssembleOptionalServicesParams): void {
  const { services, config, imageConfig } = params;
  if (config.experimentalModelRouting !== true || !config.modelRouting || !config.modelRoutingBootstrap) return;
  services[ROUTER_SERVICE_NAME] = buildRouterService({ imageConfig });
}

export function assembleDohProxyService(params: AssembleOptionalServicesParams): void {
  const { services, agentService, config, networkConfig } = params;

  if (!config.dnsOverHttps || !networkConfig.dohProxyIp) return;

  const dohService = buildDohProxyService({ config, networkConfig });
  services['doh-proxy'] = dohService;
  agentService.depends_on['doh-proxy'] = {
    condition: 'service_healthy',
  };
}

export function assembleCliProxyService(params: AssembleOptionalServicesParams): void {
  const { services, agentService, environment, config, networkConfig, imageConfig, logPaths } = params;
  const { cliProxyLogs: cliProxyLogsPath } = logPaths;

  if (!config.difcProxyHost || !networkConfig.cliProxyIp) return;

  const { service: cliService, relayService, agentEnvAdditions } = buildCliProxyService({
    config,
    networkConfig,
    cliProxyLogsPath,
    imageConfig,
  });

  if (relayService) {
    services['cli-proxy-egress'] = relayService;
  }
  services['cli-proxy'] = cliService;
  Object.assign(environment, agentEnvAdditions);
  agentService.depends_on['cli-proxy'] = {
    condition: 'service_healthy',
  };
}

export function assembleEnclaveMcpService(params: AssembleOptionalServicesParams): void {
  const { services, config, imageConfig } = params;
  const executors = config.enclaves?.executors;
  if (!config.enclaves?.enabled) return;
  if (!executors?.script.enabled && !executors?.agent.enabled && !config.enclaves.server?.enabled) return;
  const {
    toolchainImageService,
    scriptImageService,
    agentImageService,
    agentApiProxyService,
    service,
  } = buildEnclaveMcpService({ config, imageConfig, networkConfig: params.networkConfig });
  if (toolchainImageService) services['enclave-build-tools-image'] = toolchainImageService;
  if (scriptImageService) services['enclave-script-image'] = scriptImageService;
  if (agentImageService) services['enclave-agent-image'] = agentImageService;
  if (agentApiProxyService) services['enclave-agent-api-proxy'] = agentApiProxyService;
  services['enclave-mcp-server'] = service;
  // The gateway readiness gate is host-orchestrated before agent startup. There
  // is deliberately no agent dependency, mount, environment, or direct URL.
}

export function assembleTestcontainersBrokerWiring(params: AssembleOptionalServicesParams): void {
  const { config, agentService, agentVolumes, environment } = params;
  if (!config.enclaves?.testcontainers?.enabled) return;
  const active = getActiveTestcontainersRun(config.workDir);
  if (!active) return;

  // Mount inside both container root and chroot /host so DOCKER_HOST works before & after chroot.
  const translated = applyHostPathPrefixToVolumes(
    [
      `${active.socketPath}:${AGENT_TESTCONTAINERS_SOCKET_PATH}:rw`,
      `${active.socketPath}:/host${AGENT_TESTCONTAINERS_SOCKET_PATH}:rw`,
    ],
    config.dockerHostPathPrefix,
  );
  agentVolumes.push(...translated);

  environment.DOCKER_HOST = `unix://${AGENT_TESTCONTAINERS_SOCKET_PATH}`;
  environment.TESTCONTAINERS_HOST_OVERRIDE = active.gatewayIp;
  environment.AWF_TESTCONTAINERS_PROXY_IP = active.gatewayIp;
  if (active.ryuk === 'disabled') {
    environment.TESTCONTAINERS_RYUK_DISABLED = 'true';
  }

  agentService.networks = {
    ...(agentService.networks ?? {}),
    [active.networkName]: {},
  };
}
