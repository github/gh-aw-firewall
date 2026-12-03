import type { AwfFileConfig } from '../config-file';

export function mapFilesystemConfig(config: AwfFileConfig['filesystem']): Record<string, unknown> {
  return {
    filesystemAllowWrite: config?.allowWrite,
    privateHostSocketDir: config?.privateHostSocketDirs,
  };
}
