import { isSysrootEnabled } from './sysroot-service';
import { filterAgentVolumesForSysroot, finalizeSysrootVolumes } from './optional-service-mounts';
import {
  AssembleOptionalServicesParams,
  assembleApiProxyService,
  assembleCliProxyService,
  assembleDohProxyService,
  assembleEnclaveMcpService,
  assembleIptablesInitService,
  assembleRouterService,
  assembleSysrootService,
  assembleTestcontainersBrokerWiring,
  presetSidecarIpEnvVars,
} from './optional-service-assemblers';
import { runtimeUsesIptables } from '../container-runtime';
import { isGeminiProxyRoutingEnabled, shouldPinGeminiAuthType } from './credentials/gemini-cli-settings';
import {
  buildGeminiSettingsService,
  GEMINI_SETTINGS_SERVICE,
  GEMINI_SETTINGS_VOLUME,
} from './gemini-settings-service';

export { filterAgentVolumesForSysroot };

interface AssembleOptionalServicesResult {
  namedVolumes: Record<string, any> | undefined;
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
