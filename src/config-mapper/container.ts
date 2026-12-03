import type { AwfFileConfig } from '../config-file';
import { toStringIfDefined } from './helpers';

export function mapContainerConfig(config: AwfFileConfig['container']): Record<string, unknown> {
  return {
    memoryLimit: config?.memoryLimit,
    pidsLimit: toStringIfDefined(config?.pidsLimit),
    agentTimeout: toStringIfDefined(config?.agentTimeout),
    enableDind: config?.enableDind,
    workDir: config?.workDir,
    containerWorkdir: config?.containerWorkDir,
    images: config?.images,
    imageRegistry: config?.imageRegistry,
    imageTag: config?.imageTag,
    skipPull: config?.skipPull,
    buildLocal: config?.buildLocal,
    agentImage: config?.agentImage,
    tty: config?.tty,
    dockerHost: config?.dockerHost,
    dockerHostPathPrefix: config?.dockerHostPathPrefix,
    containerRuntime: config?.containerRuntime,
    runnerToolCachePath: config?.runnerToolCachePath,
    mount: config?.mounts,
  };
}
