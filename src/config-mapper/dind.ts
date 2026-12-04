import type { AwfFileConfig } from '../config-file';

export function mapDindConfig(config: AwfFileConfig['dind']): Record<string, unknown> {
  return {
    dindPreStageDirs: config?.preStageDirs,
    dindWorkDir: config?.workDir,
    dindStagingImage: config?.stagingImage,
    dindStageEngineBinaryPath: config?.stageEngineBinary?.path,
    dindStageEngineBinaryTargetPath: config?.stageEngineBinary?.targetPath,
  };
}
