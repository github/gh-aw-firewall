import { mapContainerConfig } from './container';

describe('mapContainerConfig', () => {
  it('maps container fields and renames CLI options', () => {
    expect(mapContainerConfig({
      memoryLimit: '4g',
      pidsLimit: 2000,
      agentTimeout: 15,
      enableDind: false,
      workDir: '/tmp/awf',
      containerWorkDir: '/workspace',
      images: { agent: 'agent:v1' },
      imageRegistry: 'ghcr.io/example',
      imageTag: 'v1',
      skipPull: false,
      buildLocal: false,
      agentImage: 'agent:latest',
      tty: false,
      dockerHost: 'unix:///var/run/docker.sock',
      dockerHostPathPrefix: '/host',
      containerRuntime: 'docker',
      runnerToolCachePath: '/opt/hostedtoolcache',
      mounts: ['/source:/target:ro'],
    })).toStrictEqual({
      memoryLimit: '4g',
      pidsLimit: '2000',
      agentTimeout: '15',
      enableDind: false,
      workDir: '/tmp/awf',
      containerWorkdir: '/workspace',
      images: { agent: 'agent:v1' },
      imageRegistry: 'ghcr.io/example',
      imageTag: 'v1',
      skipPull: false,
      buildLocal: false,
      agentImage: 'agent:latest',
      tty: false,
      dockerHost: 'unix:///var/run/docker.sock',
      dockerHostPathPrefix: '/host',
      containerRuntime: 'docker',
      runnerToolCachePath: '/opt/hostedtoolcache',
      mount: ['/source:/target:ro'],
    });
  });

  it('stringifies zero instead of treating it as absent', () => {
    expect(mapContainerConfig({ pidsLimit: 0, agentTimeout: 0 }))
      .toMatchObject({ pidsLimit: '0', agentTimeout: '0' });
  });

  it('leaves missing fields undefined', () => {
    const result = mapContainerConfig(undefined);
    expect(result).toHaveProperty('pidsLimit', undefined);
    expect(Object.values(result).every(value => value === undefined)).toBe(true);
    expect(mapContainerConfig({})).toStrictEqual(result);
  });
});
