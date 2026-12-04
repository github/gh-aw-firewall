import type { AwfFileConfig } from '../config-file';

export function mapEnvironmentConfig(config: AwfFileConfig['environment']): Record<string, unknown> {
  return {
    envFile: config?.envFile,
    envAll: config?.envAll,
    excludeEnv: config?.excludeEnv,
  };
}
