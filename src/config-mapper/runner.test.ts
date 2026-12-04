import { mapRunnerConfig } from './runner';

describe('mapRunnerConfig', () => {
  it('maps runner topology and sysroot image', () => {
    expect(mapRunnerConfig({ topology: 'arc-dind', sysrootImage: 'sysroot:v1' })).toStrictEqual({
      runnerTopology: 'arc-dind',
      sysrootImage: 'sysroot:v1',
    });
  });

  it.each([undefined, {}])('keeps absent runner fields undefined (%j)', (config) => {
    expect(mapRunnerConfig(config)).toStrictEqual({
      runnerTopology: undefined,
      sysrootImage: undefined,
    });
  });
});
