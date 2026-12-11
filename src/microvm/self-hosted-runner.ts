/**
 * Runner-neutral self-hosted host profile shared by the KVM-backed microVM
 * runtimes (Cloud Hypervisor and NVX).
 *
 * Both runtimes attempt execution on self-hosted GitHub Actions runners, run
 * the same capability checks before infrastructure starts, and never fall back
 * to Docker. Runtime-specific prerequisites, such as Landlock for Cloud
 * Hypervisor or seccomp `kill_process` for NVX, remain in each runtime.
 */

import { constants, promises as fs } from 'fs';
import type { WrapperConfig } from '../types';

export const DEFAULT_SELF_HOSTED_DOCKER_HOST = 'unix:///var/run/docker.sock';

export type SelfHostedRuntimeLabel = 'Cloud Hypervisor' | 'NVX';

export type SelfHostedHostCheckId = 'ubuntu-distribution' | 'cgroup-controllers' | 'kvm-open' | 'tun-open';

/** An unmet host requirement, as opposed to an unexpected I/O failure. */
export class SelfHostedRequirementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SelfHostedRequirementError';
  }
}

export interface SelfHostedHostDependencies {
  readFile(filePath: string): Promise<string>;
  access(filePath: string, mode: number): Promise<void>;
  assertHostCharacterDevice(device: string): Promise<void>;
}

export interface SelfHostedHostCheck {
  readonly id: SelfHostedHostCheckId;
  run(): Promise<void>;
}

export function isSelfHostedActionsRunner(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'self-hosted';
}

/** Self-hosted runtimes use only an explicit local Unix Docker socket. */
export function resolveSelfHostedLocalDockerHost(
  awfDockerHost: string | undefined,
  runtime: SelfHostedRuntimeLabel,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const host = awfDockerHost ?? (env.DOCKER_HOST || DEFAULT_SELF_HOSTED_DOCKER_HOST);
  if (env.DOCKER_CONTEXT || !/^unix:\/\/\/[^/\s][^\s]*$/.test(host)) {
    throw new Error(`Self-hosted ${runtime} requires a local Docker Unix socket without DOCKER_CONTEXT`);
  }
  return host;
}

/**
 * The local Docker endpoint for a primary microVM runtime on its self-hosted
 * profile, or `undefined` when no self-hosted profile applies.
 */
export function resolveSelfHostedMicrovmDockerHost(
  config: Pick<WrapperConfig, 'containerRuntime' | 'cloudHypervisor' | 'awfDockerHost'>,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (config.containerRuntime === 'cloud-hypervisor' && config.cloudHypervisor?.selfHosted) {
    return resolveSelfHostedLocalDockerHost(config.awfDockerHost, 'Cloud Hypervisor', env);
  }
  if (config.containerRuntime === 'nvx' && isSelfHostedActionsRunner(env)) {
    return resolveSelfHostedLocalDockerHost(config.awfDockerHost, 'NVX', env);
  }
  return undefined;
}

/** Opens a device read/write without following links to prove it is usable. */
export async function assertHostCharacterDevice(device: string): Promise<void> {
  const fd = await fs.open(device, constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await fd.stat()).isCharacterDevice()) {
      throw new SelfHostedRequirementError(`${device} must be a character device`);
    }
  } finally {
    await fd.close();
  }
}

export const defaultSelfHostedHostDependencies: SelfHostedHostDependencies = {
  readFile: (filePath) => fs.readFile(filePath, 'utf8'),
  access: (filePath, mode) => fs.access(filePath, mode),
  assertHostCharacterDevice,
};

/** Ordered checks common to every self-hosted microVM runtime. */
export function selfHostedHostChecks(
  dependencies: SelfHostedHostDependencies,
  runtime: SelfHostedRuntimeLabel,
): readonly SelfHostedHostCheck[] {
  return [
    {
      id: 'ubuntu-distribution',
      run: async () => {
        const release = await dependencies.readFile('/etc/os-release');
        if (!/^ID=(?:ubuntu|"ubuntu"|'ubuntu')$/m.test(release) ||
            !/^VERSION_ID=(?:24\.04|"24\.04"|'24\.04')$/m.test(release)) {
          throw new SelfHostedRequirementError(`Self-hosted ${runtime} requires Ubuntu 24.04`);
        }
      },
    },
    {
      id: 'cgroup-controllers',
      run: async () => {
        await dependencies.access('/sys/fs/cgroup/cgroup.subtree_control', constants.W_OK);
        const controllers = (await dependencies.readFile('/sys/fs/cgroup/cgroup.controllers')).trim().split(/\s+/);
        if (['cpu', 'memory', 'pids'].some(controller => !controllers.includes(controller))) {
          throw new SelfHostedRequirementError(
            `Self-hosted ${runtime} requires cgroup v2 CPU, memory, and PID controllers`,
          );
        }
      },
    },
    { id: 'kvm-open', run: () => dependencies.assertHostCharacterDevice('/dev/kvm') },
    { id: 'tun-open', run: () => dependencies.assertHostCharacterDevice('/dev/net/tun') },
  ];
}

/** Validates `docker info --format '{{json .SecurityOptions}}'` output. */
export function assertRootfulDockerSecurityOptions(stdout: string, runtime: SelfHostedRuntimeLabel): void {
  let securityOptions: unknown;
  try {
    securityOptions = JSON.parse(stdout);
  } catch {
    securityOptions = undefined;
  }
  if (!Array.isArray(securityOptions) || securityOptions.some((value: unknown) =>
    typeof value !== 'string' || /^name=(?:rootless|userns)(?:,|$)/.test(value))) {
    throw new SelfHostedRequirementError(
      `Self-hosted ${runtime} requires a rootful Docker Engine without userns-remap and with valid security options`,
    );
  }
}
