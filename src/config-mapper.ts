import type { AwfFileConfig } from './config-file';
import { mapApiProxyConfig } from './config-mapper/api-proxy';
import { mapChrootConfig } from './config-mapper/chroot';
import { mapCloudHypervisorConfig } from './config-mapper/cloud-hypervisor';
import { mapContainerConfig } from './config-mapper/container';
import { mapDindConfig } from './config-mapper/dind';
import { mapEnvironmentConfig } from './config-mapper/environment';
import { mapExperimentalConfig } from './config-mapper/experimental';
import { mapFilesystemConfig } from './config-mapper/filesystem';
import { mapLoggingConfig } from './config-mapper/logging';
import { mapNetworkConfig } from './config-mapper/network';
import { mapNvxConfig } from './config-mapper/nvx';
import { mapPlatformConfig } from './config-mapper/platform';
import { mapRateLimitingConfig } from './config-mapper/rate-limiting';
import { mapRunnerConfig } from './config-mapper/runner';
import { mapSecurityConfig } from './config-mapper/security';

export function mapAwfFileConfigToCliOptions(config: AwfFileConfig): Record<string, unknown> {
  return {
    ...mapNetworkConfig(config.network),
    ...mapFilesystemConfig(config.filesystem),
    ...mapApiProxyConfig(config.apiProxy),
    ...mapExperimentalConfig(config.experimental),
    ...mapSecurityConfig(config.security),
    ...mapContainerConfig(config.container),
    ...mapCloudHypervisorConfig(config.cloudHypervisor),
    enclaveDebugPublic: config.enclaveDebugPublic,
    ...mapNvxConfig(config.nvx),
    ...mapChrootConfig(config.chroot),
    ...mapDindConfig(config.dind),
    ...mapEnvironmentConfig(config.environment),
    ...mapLoggingConfig(config.logging),
    ...mapRateLimitingConfig(config.rateLimiting),
    ...mapPlatformConfig(config.platform),
    ...mapRunnerConfig(config.runner),

    // Unified enclaves remain config-only; executor controls are trusted AWF
    // configuration and are never projected onto invocation arguments.
    enclaves: config.enclaves,
  };
}
