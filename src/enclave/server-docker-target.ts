import { mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import execa from 'execa';
import { getAwfDockerBinary, getLocalDockerEnv } from '../docker-host';
import { isLoopbackTcpDockerHostUri } from '../option-parsers';
import type { EnclavePaths } from './paths';

export interface DockerTarget {
  endpoint: string;
}

export function remainingTimeout(deadline: number, ceiling: number): number {
  const remaining = Math.ceil(deadline - Date.now());
  if (remaining <= 0) throw new Error('Server enclave TTL expired during startup');
  return Math.min(ceiling, remaining);
}

export async function resolveDockerTarget(deadline: number): Promise<DockerTarget> {
  const env = getLocalDockerEnv();
  if (env.DOCKER_HOST && !env.DOCKER_CONTEXT) {
    if (!isLocalDockerEndpoint(env.DOCKER_HOST)) throw new Error('Server enclaves require a local Docker daemon');
    if (env.DOCKER_HOST.startsWith('tcp://')
      && (env.DOCKER_TLS || env.DOCKER_TLS_VERIFY || env.DOCKER_CERT_PATH)) {
      throw new Error('Server enclaves do not support TLS-dependent TCP Docker hosts');
    }
    return { endpoint: env.DOCKER_HOST };
  }

  let context = env.DOCKER_CONTEXT;
  if (!context) {
    const shown = await execa(getAwfDockerBinary(), ['context', 'show'], {
      env, timeout: remainingTimeout(deadline, 30_000),
    });
    context = shown.stdout.trim();
  }
  if (!context) throw new Error('Unable to resolve the selected Docker context');
  const inspected = await execa(getAwfDockerBinary(), [
    'context', 'inspect', context, '--format', '{{json .Endpoints.docker}}',
  ], { env, timeout: remainingTimeout(deadline, 30_000) });
  let endpoint: unknown;
  try {
    endpoint = (JSON.parse(inspected.stdout) as { Host?: unknown }).Host;
  } catch {
    throw new Error('Unable to resolve the selected Docker context endpoint');
  }
  if (typeof endpoint !== 'string' || !endpoint.startsWith('unix://')) {
    throw new Error('Server enclaves require a local Docker daemon');
  }
  return { endpoint };
}

function isLocalDockerEndpoint(endpoint: string): boolean {
  return endpoint.startsWith('unix://') || isLoopbackTcpDockerHostUri(endpoint);
}

/**
 * Docker's `proxies` config injects credentials into created containers.
 * The explicit validated --host pins daemon selection, so this config can be
 * empty without changing the selected daemon context.
 */
export function prepareDockerConfig(paths: EnclavePaths): string {
  const configDir = join(paths.root, 'server-docker');
  mkdirSync(configDir, { mode: 0o700, recursive: true });
  writeFileSync(join(configDir, 'config.json'), '{}\n', { mode: 0o600 });
  return configDir;
}

export function dockerEnv(target: DockerTarget): NodeJS.ProcessEnv {
  const env = getLocalDockerEnv();
  delete env.DOCKER_CONTEXT;
  env.DOCKER_HOST = target.endpoint;
  return env;
}

export function watchdogEnv(target: DockerTarget): NodeJS.ProcessEnv {
  const env = dockerEnv(target);
  delete env.DOCKER_CONFIG;
  return env;
}

export function dockerArgs(target: DockerTarget, args: string[], configDir?: string): string[] {
  return [
    ...(configDir ? ['--config', configDir] : []),
    '--host', target.endpoint,
    ...args,
  ];
}

export function isMissingContainer(errorText: string | undefined): boolean {
  return /no such (?:container|object)|not found/i.test(errorText ?? '');
}
