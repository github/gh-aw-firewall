import type { AwfFileConfig } from '../config-file';

export function mapExperimentalConfig(config: AwfFileConfig['experimental']): Record<string, unknown> {
  return {
    experimentalModelRouting: config?.modelRouting,
  };
}
