import { spawn } from 'child_process';
import type { Writable } from 'stream';
import execa from 'execa';
import { getAwfDockerBinary } from '../docker-host';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';
import { dockerArgs, dockerEnv, remainingTimeout, type DockerTarget } from './server-docker-target';

export const relay = '/busybox';
export const serverLabel = 'awf.enclave.server';
export const expiryLabel = 'awf.enclave.expires-at';

export function exportServerImageToStream(
  dockerBinary: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  output: Writable,
  timeout: number,
): Promise<string> {
  const child = spawn(dockerBinary, args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeout);
  const stopOnOutputClose = () => {
    if (!output.writableFinished) child.kill('SIGKILL');
  };
  output.once('close', stopOnOutputClose);
  return new Promise((resolve, reject) => {
    child.once('error', error => {
      clearTimeout(timer);
      output.off('close', stopOnOutputClose);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(timer);
      output.off('close', stopOnOutputClose);
      if (code === 0) resolve('');
      else reject(new Error('Failed to export server image'));
    });
    child.stdout?.pipe(output);
  });
}

export async function prepareImage(config: Pick<EnclaveServerExecutorConfig, 'image'>, target: DockerTarget, deadline: number) {
  const options = { env: dockerEnv(target), timeout: remainingTimeout(deadline, 30_000) };
  const inspect = ['image', 'inspect', '--format', '{{len .Config.Volumes}}', config.image];
  let image = await execa(getAwfDockerBinary(), dockerArgs(target, inspect), {
    ...options, reject: false,
  });
  if (image.exitCode !== 0) {
    await execa(getAwfDockerBinary(), dockerArgs(target, ['pull', config.image]), {
      ...options, timeout: remainingTimeout(deadline, 120_000),
    });
    image = await execa(getAwfDockerBinary(), dockerArgs(target, inspect), {
      ...options, timeout: remainingTimeout(deadline, 30_000),
    });
  }
  if (image.stdout !== '0') throw new Error('Server enclave images cannot declare writable volumes');
}

export async function createContainer(
  config: EnclaveServerExecutorConfig,
  runId: string,
  expiresAt: number,
  dockerConfig: string,
  target: DockerTarget,
  deadline: number,
) {
  const options = { env: dockerEnv(target), timeout: remainingTimeout(deadline, 30_000) };
  const tmpfsArgs = ['/tmp', ...config.writablePaths].flatMap((mountPath) => [
    '--tmpfs', `${mountPath}:rw,nosuid,nodev,noexec,size=${config.tmpfsLimit}`,
  ]);
  // The explicit host pins the validated daemon; the empty config omits proxies.
  const { stdout: id } = await execa(getAwfDockerBinary(), dockerArgs(target, [
    'create', '--pull=never', '--label', `awf.enclave.run=${runId}`, '--label', `${serverLabel}=true`,
    '--label', `${expiryLabel}=${expiresAt}`,
    '--runtime', 'runc',
    '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--no-healthcheck', '--log-driver', 'none', ...tmpfsArgs,
    '--memory', config.memoryLimit, '--memory-swap', config.memoryLimit,
    '--cpus', config.cpuLimit, '--pids-limit', String(config.pidsLimit),
    '--mount', `type=bind,source=/usr/bin/busybox,target=${relay},readonly`, config.image,
  ], dockerConfig), options);
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid server enclave container identity');
  return id;
}
