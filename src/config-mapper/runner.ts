import type { AwfFileConfig } from '../config-file';

export function mapRunnerConfig(config: AwfFileConfig['runner']): Record<string, unknown> {
  return {
    runnerTopology: config?.topology,
    sysrootImage: config?.sysrootImage,
  };
}
