import type { WrapperConfig } from '../types';
import {
  assertRootfulDockerSecurityOptions,
  isSelfHostedActionsRunner,
  resolveSelfHostedMicrovmDockerHost,
  selfHostedHostChecks,
  type SelfHostedHostDependencies,
} from './self-hosted-runner';
import { checkNvxSelfHostedHost } from '../nvx/self-hosted-host';

const selfHostedEnv = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' };

function hostDependencies(files: Record<string, string> = {}): SelfHostedHostDependencies {
  const hostFiles: Record<string, string> = {
    '/etc/os-release': 'ID=ubuntu\nVERSION_ID="24.04"\n',
    '/sys/fs/cgroup/cgroup.controllers': 'cpuset cpu io memory pids\n',
    ...files,
  };
  return {
    readFile: jest.fn(async (file: string) => hostFiles[file]),
    access: jest.fn().mockResolvedValue(undefined),
    assertHostCharacterDevice: jest.fn().mockResolvedValue(undefined),
  };
}

describe('self-hosted microVM runner profile', () => {
  it('detects only self-hosted GitHub Actions runners', () => {
    expect(isSelfHostedActionsRunner(selfHostedEnv)).toBe(true);
    expect(isSelfHostedActionsRunner({ GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' })).toBe(false);
    expect(isSelfHostedActionsRunner({ RUNNER_ENVIRONMENT: 'self-hosted' })).toBe(false);
  });

  it.each([
    [{ containerRuntime: 'cloud-hypervisor', cloudHypervisor: { selfHosted: true } }, {}, 'unix:///var/run/docker.sock'],
    [{ containerRuntime: 'nvx' }, selfHostedEnv, 'unix:///var/run/docker.sock'],
    [{ containerRuntime: 'nvx', awfDockerHost: 'unix:///run/docker.sock' }, selfHostedEnv, 'unix:///run/docker.sock'],
    [{ containerRuntime: 'nvx' }, { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' }, undefined],
    [{ containerRuntime: 'cloud-hypervisor', cloudHypervisor: {} }, selfHostedEnv, undefined],
  ])('pins a local Docker socket for %j', (config, env, expected) => {
    expect(resolveSelfHostedMicrovmDockerHost(config as WrapperConfig, env)).toBe(expected);
  });

  it.each([
    [{ ...selfHostedEnv, DOCKER_HOST: 'tcp://remote.example:2375' }, /Self-hosted NVX requires a local Docker Unix socket/],
    [{ ...selfHostedEnv, DOCKER_CONTEXT: 'remote' }, /without DOCKER_CONTEXT/],
  ])('rejects a remote Docker endpoint for NVX (%#)', (env, error) => {
    expect(() => resolveSelfHostedMicrovmDockerHost({ containerRuntime: 'nvx' } as WrapperConfig, env))
      .toThrow(error);
  });

  it('runs the shared checks in a stable order and opens both devices', async () => {
    const dependencies = hostDependencies();
    const checks = selfHostedHostChecks(dependencies, 'NVX');
    expect(checks.map(check => check.id)).toEqual(['ubuntu-distribution', 'cgroup-controllers', 'kvm-open', 'tun-open']);
    for (const check of checks) await check.run();
    expect(dependencies.assertHostCharacterDevice).toHaveBeenNthCalledWith(1, '/dev/kvm');
    expect(dependencies.assertHostCharacterDevice).toHaveBeenNthCalledWith(2, '/dev/net/tun');
  });

  it.each([
    ['["name=seccomp,profile=builtin","name=cgroupns"]', undefined],
    ['["name=rootless"]', /rootful Docker Engine/],
    ['["name=userns"]', /rootful Docker Engine/],
    ['not json', /rootful Docker Engine/],
  ])('validates Docker security options %s', (stdout, error) => {
    if (error) expect(() => assertRootfulDockerSecurityOptions(stdout, 'NVX')).toThrow(error);
    else expect(() => assertRootfulDockerSecurityOptions(stdout, 'NVX')).not.toThrow();
  });

  it('applies the shared host checks and rootful Docker requirement to NVX', async () => {
    const readDockerSecurityOptions = jest.fn().mockResolvedValue('["name=seccomp,profile=builtin"]');
    await expect(checkNvxSelfHostedHost({ ...hostDependencies(), readDockerSecurityOptions })).resolves.toBeUndefined();

    const debian = { ...hostDependencies({ '/etc/os-release': 'ID=debian\nVERSION_ID="12"\n' }), readDockerSecurityOptions };
    readDockerSecurityOptions.mockClear();
    await expect(checkNvxSelfHostedHost(debian)).rejects.toThrow('Self-hosted NVX requires Ubuntu 24.04');
    expect(readDockerSecurityOptions).not.toHaveBeenCalled();

    await expect(checkNvxSelfHostedHost({
      ...hostDependencies(), readDockerSecurityOptions: jest.fn().mockResolvedValue('["name=rootless"]'),
    })).rejects.toThrow(/Self-hosted NVX requires a rootful Docker Engine/);
  });
});
