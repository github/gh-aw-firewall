import * as fs from 'fs';
import * as path from 'path';
import { WrapperConfig } from '../types';
import { DEFAULT_DNS_SERVERS } from '../dns-resolver';
import { parseImageTag } from '../image-tag';
import { resolveRuntimeImage, validateCustomImageManifest } from '../image-resolver';
import { SslConfig } from '../host-env';
import { resolveAgentHome } from '../agent-home';
import { LogPaths } from '../log-paths';
import { buildSquidService, ImageBuildConfig, NetworkConfig } from '../services/squid-service';
import { buildAgentEnvironment, buildAgentVolumes, buildAgentService } from '../services/agent-service';
import { filterAgentVolumesForSysroot } from '../services/optional-services';
import { runtimeNeedsStaticDns, runtimeUsesComposeAgent } from '../container-runtime';
import { dockerSensitiveTmpfs } from '../sensitive-paths';
import { buildInternalServiceHosts } from '../services/internal-service-hosts';
import { GEMINI_SETTINGS_MOUNT, GEMINI_SETTINGS_VOLUME } from '../services/gemini-settings-service';
import {
  isGeminiProxyRoutingEnabled,
  shouldPinGeminiAuthType,
  GEMINI_CLI_SYSTEM_SETTINGS_DIRECTORY,
} from '../services/credentials/gemini-cli-settings';

export function resolveComposeImageConfig(config: WrapperConfig, projectRoot: string): ImageBuildConfig {
  validateCustomImageManifest(config);

  // Guard: --build-local requires full repo checkout (not available in standalone bundle)
  if (config.buildLocal) {
    const containersDir = path.join(projectRoot, 'containers');
    if (!fs.existsSync(containersDir)) {
      throw new Error(
        'The --build-local flag requires a full repository checkout. ' +
        'It is not supported with the standalone bundle. ' +
        'Use the npm package or clone the repository instead.'
      );
    }
  }

  // Default to GHCR images unless buildLocal is explicitly set
  const registry = config.imageRegistry || 'ghcr.io/github/gh-aw-firewall';
  const parsedImageTag = parseImageTag(config.imageTag || 'latest');

  return {
    useGHCR: !config.buildLocal,
    registry,
    parsedTag: parsedImageTag,
    projectRoot,
    resolveImage: name => resolveRuntimeImage(config, name, registry, parsedImageTag),
  };
}

interface BuildBaseServicesParams {
  config: WrapperConfig;
  networkConfig: NetworkConfig;
  sslConfig?: SslConfig;
  squidConfigContent?: string;
  imageConfig: ImageBuildConfig;
  logPaths: LogPaths;
  initSignalDir: string;
  options: Pick<Parameters<typeof buildAgentVolumes>[0], 'pathExists' | 'prepareNestedMountpoints'> & {
    effectiveHome?: string;
  };
}

export function buildBaseServices(params: BuildBaseServicesParams) {
  const { config, networkConfig, sslConfig, squidConfigContent, imageConfig, logPaths, initSignalDir, options } = params;
  const { projectRoot } = imageConfig;
  const dnsServers = config.dnsServers || DEFAULT_DNS_SERVERS;

  const squidService = buildSquidService({
    config,
    networkConfig,
    sslConfig,
    squidConfigContent,
    squidLogsPath: logPaths.squidLogs,
    imageConfig,
  });

  const environment = buildAgentEnvironment({
    config,
    networkConfig,
    dnsServers,
    sslConfig,
  });

  const effectiveHome = options.effectiveHome ?? resolveAgentHome(config);
  const workspaceDir = process.env.GITHUB_WORKSPACE || process.cwd();
  const stageGeminiSettings = isGeminiProxyRoutingEnabled(config) && shouldPinGeminiAuthType(config);

  const agentVolumes = buildAgentVolumes({
    config,
    internalServiceHosts: runtimeNeedsStaticDns(config.containerRuntime)
      ? buildInternalServiceHosts({
          squidIp: networkConfig.squidIp,
          apiProxyIp: networkConfig.proxyIp,
          cliProxyIp: networkConfig.cliProxyIp,
        })
      : undefined,
    sslConfig,
    projectRoot,
    effectiveHome,
    workspaceDir,
    agentLogsPath: logPaths.agentLogs,
    sessionStatePath: logPaths.sessionState,
    initSignalDir,
    pathExists: options.pathExists,
    prepareNestedMountpoints: options.prepareNestedMountpoints,
    additionalMounts: stageGeminiSettings ? [GEMINI_SETTINGS_MOUNT] : [],
    nestedMountpointOptions: {
      sensitiveTmpfs: runtimeUsesComposeAgent(config.containerRuntime) ? dockerSensitiveTmpfs(config.workDir) : [],
      ...(stageGeminiSettings ? {
        directoryVolumeSources: [GEMINI_SETTINGS_VOLUME],
        rootOwnedTargets: [`/host${GEMINI_CLI_SYSTEM_SETTINGS_DIRECTORY}`],
      } : {}),
    },
    filterVolumes: config.runnerTopology === 'arc-dind'
      ? volumes => filterAgentVolumesForSysroot(volumes, config, effectiveHome)
      : undefined,
  });

  const agentService = buildAgentService({
    config,
    networkConfig,
    environment,
    agentVolumes,
    dnsServers,
    imageConfig,
  });

  // For microVM backends (e.g. sbx), the agent is NOT a compose service —
  // it's launched externally. We still build the agent service object so that
  // optional-services can wire depends_on edges for infra containers, but we
  // omit it from the final compose output.
  const includeAgent = runtimeUsesComposeAgent(config.containerRuntime);
  const services: Record<string, any> = {
    'squid-proxy': squidService,
    ...(includeAgent ? { 'agent': agentService } : {}),
  };

  return { services, squidService, agentService, agentVolumes, environment, effectiveHome, includeAgent };
}
