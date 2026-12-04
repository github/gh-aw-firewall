import type { AwfFileConfig } from '../config-file';

export function mapPlatformConfig(config: AwfFileConfig['platform']): Record<string, unknown> {
  return {
    platformType: config?.type,
  };
}
