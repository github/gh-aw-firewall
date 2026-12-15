import * as path from 'path';
import { WrapperConfig } from '../types';
import { LogPaths } from '../log-paths';
import { logger } from '../logger';
import { buildIptablesInitService } from './agent-service';
import { buildApiProxyService } from './api-proxy-service';
import { buildDohProxyService } from './doh-proxy-service';
import { buildCliProxyService } from './cli-proxy-service';
import { buildEnclaveMcpService } from './enclave-mcp-service';
import {
  AGENT_TESTCONTAINERS_SOCKET_PATH,
  getActiveTestcontainersRun,
} from '../enclave/testcontainers-lifecycle';
import { buildRouterService, ROUTER_SERVICE_NAME } from './router-service';
import { buildSysrootStageService, isSysrootEnabled } from './sysroot-service';
import { resolveDockerHostGateway } from './host-gateway';
import { runtimeUsesIptables } from '../container-runtime';
import { applyHostPathPrefixToVolumes, normalizeDockerHostPathPrefix, prefixHostPath } from './host-path-prefix';
import { buildCustomVolumeMounts } from './agent-volumes/workspace-mounts';
import { resolveComposeFilesystemAllowWrite } from './agent-volumes/filesystem-write-policy';
import { NetworkConfig, ImageBuildConfig } from './squid-service';
import { isGeminiProxyRoutingEnabled, shouldPinGeminiAuthType } from './credentials/gemini-cli-settings';
import {
  buildGeminiSettingsService,
  GEMINI_SETTINGS_SERVICE,
  GEMINI_SETTINGS_VOLUME,
} from './gemini-settings-service';

interface AssembleOptionalServicesParams {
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

interface AssembleOptionalServicesResult {
  namedVolumes: Record<string, any> | undefined;
}

function presetSidecarIpEnvVars(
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

export function filterAgentVolumesForSysroot(
  agentVolumes: string[],
  config: WrapperConfig,
  effectiveHome: string,
): string[] {
  const sysrootShadowedTargets = new Set([
    '/host/usr',
    '/host/bin',
    '/host/sbin',
    '/host/lib',
    '/host/lib64',
    '/host/opt',
  ]);
  // `agentVolumes` has already had `--docker-host-path-prefix` applied (it's
  // the last step of `buildAgentVolumes`), so a bare `workDir`/`effectiveHome`
  // no longer matches its own derived mount sources once that prefix is set.
  // Prefix them the same way before comparing, or every match below silently
  // stops firing on split-fs (ARC/DinD) runs — see gh-aw-firewall#7994.
  const normalizedDockerHostPathPrefix = config.dockerHostPathPrefix
    ? normalizeDockerHostPathPrefix(config.dockerHostPathPrefix)
    : '';
  const prefixedHostPath = (hostPath: string): string =>
    normalizedDockerHostPathPrefix ? prefixHostPath(hostPath, normalizedDockerHostPathPrefix) : hostPath;
  const normalizedWorkDirPrefix = prefixedHostPath(config.workDir).replace(/\/+$/, '');
  const prefixedEffectiveHome = prefixedHostPath(effectiveHome);
  const hostHomeMountPrefix = `/host${effectiveHome}`;
  const toolCacheSource = config.runnerToolCachePath
    ? prefixedHostPath(config.runnerToolCachePath).replace(/\/+$/, '') || '/'
    : undefined;
  const toolCacheTarget = config.runnerToolCachePath
    ? `/host${path.resolve(config.runnerToolCachePath).replace(/\/+$/, '')}`
    : undefined;
  // Source:target pairs of explicitly supplied `--mount` specs.  Their sources
  // are chosen by the caller (the gh-aw compiler or the user), who asserts the
  // Docker daemon can resolve them, so they must survive the sysroot filter even
  // when they target the chroot home root.  Matching on both source and target
  // keeps AWF's own mounts to the same target subject to the filter.
  const explicitMountSpecs = collectCustomMountSpecs(config);
  const isProtectedCustomDescendant = (source: string, target: string, mode: string): boolean =>
    mode === 'ro' && [...explicitMountSpecs].some(spec => {
      const [parentSource, parentTarget] = spec.split(':');
      return source.startsWith(`${parentSource}/`) &&
        target === `${parentTarget}${source.slice(parentSource.length)}`;
    });

  const filtered = agentVolumes.filter(volume => {
    const parts = volume.split(':');
    if (parts.length < 2) return true; // Keep malformed entries unchanged
    const source = parts[0];
    const target = parts[1];
    const mode = parts[2] ?? '';

    // Drop sysroot-shadowed targets (system binaries provided by volume)
    if (sysrootShadowedTargets.has(target)) return false;

    // Drop mounts sourced from AWF workDir (runner's unshared /tmp/awf-*).
    // Matches: the workDir itself, paths under it (`workDir/…`), and the known
    // sibling pattern `workDir-…` (e.g. `${workDir}-chroot-home`).  Using three
    // explicit conditions avoids dropping unrelated bind mounts when workDir is
    // configured to a short or non-unique prefix.
    if (
      source === normalizedWorkDirPrefix ||
      source.startsWith(normalizedWorkDirPrefix + '/') ||
      source.startsWith(normalizedWorkDirPrefix + '-')
    ) {
      return false;
    }
    // Drop home dot-directory mounts (e.g. .cache, .config) — sysroot provides them.
    // Keep workspace/work paths (e.g. _work/_temp/gh-aw) since those are user-supplied
    // custom mounts or tool-cache mounts that the sysroot doesn't provide.
    // Keep explicitly supplied `--mount` specs: the caller vouches for their
    // daemon visibility, and a writable `/host$HOME` is required for the
    // credential-hiding overlays and the agent entrypoint to work.
    if (
      source.startsWith(prefixedEffectiveHome) &&
      target.startsWith(hostHomeMountPrefix) &&
      !explicitMountSpecs.has(mountSpecKey(source, target)) &&
      !(source.replace(/\/+$/, '') === toolCacheSource && target.replace(/\/+$/, '') === toolCacheTarget &&
        mode.split(',').includes('ro')) &&
      !isProtectedCustomDescendant(source, target, parts[2])
    ) {
      const normalizedSource = source.replace(/\/+$/, '') || '/';
      const relPath = normalizedSource.slice(prefixedEffectiveHome.length);
      if (relPath.startsWith('/.') || relPath === '') return false;
    }

    return true;
  });

  return dropUnbackedHostHomeOverlays(
    filtered,
    hostHomeMountPrefix,
    // Mirrors the gate in buildAgentVolumes: a microVM runtime's policy is
    // enforced against its own exports, never against compose bind mounts.
    resolveComposeFilesystemAllowWrite(config) !== undefined,
  );
}

/**
 * Collects `source:target` keys for the bind mounts produced from explicitly
 * supplied `--mount` specs, transformed exactly as `buildAgentVolumes` does
 * (`buildCustomVolumeMounts` prefixes targets with `/host`, then the host path
 * prefix is applied).  Keying on both ends means AWF's own mounts to the same
 * target are still subject to the sysroot filter.
 */
function collectCustomMountSpecs(config: WrapperConfig): Set<string> {
  const specs = new Set<string>();
  const transformed = applyHostPathPrefixToVolumes(
    buildCustomVolumeMounts(config.volumeMounts, config.dockerHostPathPrefix, { quiet: true }),
    config.dockerHostPathPrefix,
  );

  for (const mount of transformed) {
    const parts = mount.split(':');
    if (parts.length < 2) continue;
    if (!parts[0] || !parts[1]) continue;
    specs.add(mountSpecKey(parts[0], parts[1]));
  }
  return specs;
}

function mountSpecKey(source: string, target: string): string {
  const normalize = (value: string) => value.replace(/\/+$/, '') || '/';
  return `${normalize(source)}:${normalize(target)}`;
}

/**
 * Removes `/dev/null` credential overlays when no host-home mount backs them.
 * Read-only home shares retain masks for visible credentials; missing mask
 * targets are handled by the topology pruning pass. The equivalent overlays
 * at the un-prefixed `$HOME` path (on the container's own rootfs) are kept.
 */
function dropUnbackedHostHomeOverlays(
  volumes: string[],
  hostHomeMountPrefix: string,
  enforceWritePolicy: boolean,
): string[] {
  const containsPath = (parent: string, candidate: string): boolean =>
    parent === '/' || candidate === parent || candidate.startsWith(`${parent}/`);
  const hasHostHomeExposure = volumes.some(volume => {
    const parts = volume.split(':');
    const target = (parts[1] || '').replace(/\/+$/, '') || '/';
    return parts[0] !== '/dev/null' &&
      (containsPath(target, hostHomeMountPrefix) || containsPath(hostHomeMountPrefix, target));
  });
  const hasWritableHostHome = volumes.some(volume => {
    const parts = volume.split(':');
    if (parts.length < 2) return false;
    if (parts[0] === '/dev/null') return false;
    const target = (parts[1] || '').replace(/\/+$/, '') || '/';
    const mode = parts[2] || 'rw';
    return containsPath(target, hostHomeMountPrefix) && mode !== 'ro';
  });

  if (hasWritableHostHome) return volumes;

  const overlayPrefix = `${hostHomeMountPrefix}/`;
  const kept = volumes.filter(volume => {
    const parts = volume.split(':');
    if (parts.length < 2) return true;
    if (parts[0] !== '/dev/null' || !(parts[1] || '').startsWith(overlayPrefix)) return true;
    // Executable protection can make a home share read-only. Credentials that
    // remain visible through it still need masks, unlike unbacked placeholders.
    return volumes.some(candidate => {
      const [source, target] = candidate.split(':');
      return source !== '/dev/null' && target &&
        containsPath(target.replace(/\/+$/, '') || '/', parts[1].replace(/\/+$/, '') || '/');
    });
  });

  const dropped = volumes.length - kept.length;
  if (dropped > 0) {
    if (enforceWritePolicy && hasHostHomeExposure) {
      throw new Error(
        `filesystem.allowWrite cannot safely protect ${hostHomeMountPrefix} on an ARC/DinD sysroot ` +
        'because doing so would disable credential-hiding overlays; allow the home mount or remove it',
      );
    }
    logger.warn(
      `No writable ${hostHomeMountPrefix} mount survived the sysroot filter; skipping ${dropped} ` +
      'credential-hiding overlay(s) under that path (the container could not start otherwise). ' +
      'Credential files under the chroot home are NOT masked for this run — pass a writable ' +
      `--mount <host-home>:${hostHomeMountPrefix.replace(/^\/host/, '')}:rw to restore masking.`,
    );
  }

  return kept;
}

function assembleSysrootService(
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

function assembleIptablesInitService(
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

function assembleApiProxyService(params: AssembleOptionalServicesParams): void {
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

function assembleRouterService(params: AssembleOptionalServicesParams): void {
  const { services, config, imageConfig } = params;
  if (config.experimentalModelRouting !== true || !config.modelRouting || !config.modelRoutingBootstrap) return;
  services[ROUTER_SERVICE_NAME] = buildRouterService({ imageConfig });
}

function assembleDohProxyService(params: AssembleOptionalServicesParams): void {
  const { services, agentService, config, networkConfig } = params;

  if (!config.dnsOverHttps || !networkConfig.dohProxyIp) return;

  const dohService = buildDohProxyService({ config, networkConfig });
  services['doh-proxy'] = dohService;
  agentService.depends_on['doh-proxy'] = {
    condition: 'service_healthy',
  };
}

function assembleCliProxyService(params: AssembleOptionalServicesParams): void {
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

function assembleEnclaveMcpService(params: AssembleOptionalServicesParams): void {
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

function assembleTestcontainersBrokerWiring(params: AssembleOptionalServicesParams): void {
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

function finalizeSysrootVolumes(
  agentVolumes: string[],
  sysrootActive: boolean,
): Record<string, any> | undefined {
  if (!sysrootActive) return undefined;
  agentVolumes.push('sysroot:/host:rw');
  return { sysroot: {} };
}

/**
 * Inserts all optional sidecar services into `services`, wires `depends_on`
 * edges on `agentService`, and mutates `environment` with any env-var additions
 * required by those sidecars.
 *
 * Environment pre-sets (AWF_API_PROXY_IP, AWF_CLI_PROXY_IP) are applied before
 * the iptables-init service is constructed so that the init container's
 * environment object — which is captured at definition time — already contains
 * the correct values.
 *
 * @returns namedVolumes — the Docker Compose top-level `volumes` map, or
 *   `undefined` when no named volumes are required.
 */
export function assembleOptionalServices(
  params: AssembleOptionalServicesParams,
): AssembleOptionalServicesResult {
  const { agentVolumes, environment, config, networkConfig, imageConfig } = params;

  const networkIsolation = !!config.networkIsolation;
  const includeComposeAgent = params.includeComposeAgent !== false;
  const sysrootActive = isSysrootEnabled(config);

  // Skip the iptables-init container when egress isn't governed by host-netns
  // iptables — either topology-based network isolation, or a runtime whose
  // network stack can't use those rules (e.g. gVisor's isolated netstack).
  const skipIptables = networkIsolation || !runtimeUsesIptables(config.containerRuntime);

  presetSidecarIpEnvVars(environment, config, networkConfig);
  assembleEnclaveMcpService(params);
  if (includeComposeAgent) {
    assembleTestcontainersBrokerWiring(params);
  }
  assembleRouterService(params);
  if (includeComposeAgent) {
    assembleSysrootService(params, imageConfig.registry, imageConfig.parsedTag, sysrootActive);
    assembleIptablesInitService(params, skipIptables);
  }
  assembleApiProxyService(params);
  assembleDohProxyService(params);
  assembleCliProxyService(params);

  let namedVolumes = includeComposeAgent
    ? finalizeSysrootVolumes(agentVolumes, sysrootActive)
    : undefined;
  if (includeComposeAgent && isGeminiProxyRoutingEnabled(config) && shouldPinGeminiAuthType(config)) {
    params.services[GEMINI_SETTINGS_SERVICE] = buildGeminiSettingsService(params.agentService);
    params.agentService.depends_on[GEMINI_SETTINGS_SERVICE] = {
      condition: 'service_completed_successfully',
    };
    namedVolumes = { ...namedVolumes, [GEMINI_SETTINGS_VOLUME]: {} };
  }
  return { namedVolumes };
}

/** @internal Exported for focused unit tests. */
// ts-prune-ignore-next
export const testHelpers = {
  presetSidecarIpEnvVars,
  filterAgentVolumesForSysroot,
  assembleRouterService,
};
