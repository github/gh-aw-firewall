import { mapDindConfig } from './dind';

describe('mapDindConfig', () => {
  it('maps staging configuration including nested binary paths', () => {
    expect(mapDindConfig({
      preStageDirs: false,
      workDir: '/staging',
      stagingImage: 'staging:v1',
      stageEngineBinary: { path: '/source/copilot', targetPath: '/bin/copilot' },
    })).toStrictEqual({
      dindPreStageDirs: false,
      dindWorkDir: '/staging',
      dindStagingImage: 'staging:v1',
      dindStageEngineBinaryPath: '/source/copilot',
      dindStageEngineBinaryTargetPath: '/bin/copilot',
    });
  });

  it.each([undefined, {}, { stageEngineBinary: {} }])('handles absent nested paths (%j)', (config) => {
    expect(mapDindConfig(config)).toStrictEqual({
      dindPreStageDirs: undefined,
      dindWorkDir: undefined,
      dindStagingImage: undefined,
      dindStageEngineBinaryPath: undefined,
      dindStageEngineBinaryTargetPath: undefined,
    });
  });
});
