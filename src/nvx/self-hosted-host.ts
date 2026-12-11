import execa from 'execa';
import { getAwfDockerBinary, getLocalDockerEnv } from '../docker-host';
import {
  assertRootfulDockerSecurityOptions,
  defaultSelfHostedHostDependencies,
  selfHostedHostChecks,
  type SelfHostedHostDependencies,
} from '../microvm/self-hosted-runner';
import { resolveTrustedNvxHostTool } from './preflight';

export interface NvxSelfHostedHostDependencies extends SelfHostedHostDependencies {
  readDockerSecurityOptions(): Promise<string>;
}

const defaultDependencies: NvxSelfHostedHostDependencies = {
  ...defaultSelfHostedHostDependencies,
  readDockerSecurityOptions: async () => {
    const docker = getAwfDockerBinary();
    if (docker !== await resolveTrustedNvxHostTool('docker')) {
      throw new Error('Self-hosted NVX requires the trusted Docker client for all operations');
    }
    const result = await execa(docker, ['info', '--format', '{{json .SecurityOptions}}'], {
      env: getLocalDockerEnv(),
      extendEnv: false,
      reject: false,
      timeout: 10_000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (result.exitCode !== 0) {
      throw new Error(`${docker} info failed with code ${result.exitCode}: ${result.stderr.trim()}`);
    }
    return result.stdout;
  },
};

/**
 * Shared self-hosted runner checks for NVX, run before any infrastructure
 * starts. NVX-specific prerequisites (seccomp `kill_process`, trusted tools,
 * artifact attestation) remain in `runNvxPreflight`.
 */
export async function checkNvxSelfHostedHost(
  dependencies: NvxSelfHostedHostDependencies = defaultDependencies,
): Promise<void> {
  for (const check of selfHostedHostChecks(dependencies, 'NVX')) await check.run();
  assertRootfulDockerSecurityOptions(await dependencies.readDockerSecurityOptions(), 'NVX');
}
