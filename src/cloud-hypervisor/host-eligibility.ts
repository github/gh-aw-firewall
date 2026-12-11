/**
 * Cloud Hypervisor Actions runner eligibility.
 *
 * The default and enclave profiles use the GitHub-hosted gate. The opt-in
 * primary profile uses the self-hosted gate. These checks do not replace
 * privileged runtime preflight or artifact verification.
 */

import { CloudHypervisorUnsupportedHostError } from './errors';
import type { HostPreflightReason } from './host-preflight-progress';

export interface GithubHostedRunnerEnv {
  platform: NodeJS.Platform;
  arch: string;
  /** `GITHUB_ACTIONS` — `"true"` when running inside a GitHub Actions job. */
  githubActions?: string;
  /** `RUNNER_ENVIRONMENT` — `"github-hosted"` or `"self-hosted"`. */
  runnerEnvironment?: string;
  /** `ImageOS` — e.g. `"ubuntu24"`, set on GitHub-hosted runner images. */
  imageOs?: string;
}

export interface GithubHostedRunnerEligibility {
  eligible: boolean;
  /** Present only when `eligible` is `false`; explains which check failed. */
  reason?: string;
  code?: HostPreflightReason;
}

function currentEnv(): GithubHostedRunnerEnv {
  return {
    platform: process.platform,
    arch: process.arch,
    githubActions: process.env.GITHUB_ACTIONS,
    runnerEnvironment: process.env.RUNNER_ENVIRONMENT,
    imageOs: process.env.ImageOS,
  };
}

function actionsPlatformRejection(env: GithubHostedRunnerEnv): GithubHostedRunnerEligibility | undefined {
  if (env.platform !== 'linux') {
    return { eligible: false, code: 'platform-unsupported', reason: `Cloud Hypervisor requires Linux; found ${env.platform}` };
  }
  if (env.arch !== 'x64') {
    return {
      eligible: false,
      code: 'architecture-unsupported',
      reason: `Cloud Hypervisor requires x86_64 runners; found Node architecture ${env.arch}`,
    };
  }
  if (env.githubActions !== 'true') {
    return {
      eligible: false,
      code: 'github-actions-required',
      reason: 'Cloud Hypervisor is supported only inside GitHub Actions runs (GITHUB_ACTIONS != "true")',
    };
  }
}

/** Check the default runner profile; privileged checks run separately. */
export function evaluateGithubHostedRunnerEligibility(
  env: GithubHostedRunnerEnv = currentEnv(),
): GithubHostedRunnerEligibility {
  const rejection = actionsPlatformRejection(env);
  if (rejection) return rejection;
  if (env.runnerEnvironment !== 'github-hosted') {
    return {
      eligible: false,
      code: 'runner-not-github-hosted',
      reason: 'Cloud Hypervisor is supported only on GitHub-hosted runners, not self-hosted ' +
        `(RUNNER_ENVIRONMENT=${env.runnerEnvironment ?? 'unset'})`,
    };
  }
  if (!env.imageOs || !/^ubuntu/i.test(env.imageOs)) {
    return {
      eligible: false,
      code: 'ubuntu-image-required',
      reason: `Cloud Hypervisor requires a GitHub-hosted Ubuntu runner image (ImageOS=${env.imageOs ?? 'unset'})`,
    };
  }
  return { eligible: true };
}

/**
 * Throws with `evaluateGithubHostedRunnerEligibility`'s reason when the
 * current host is not an eligible GitHub-hosted Ubuntu x86_64 KVM runner.
 */
export function assertGithubHostedRunnerEligibility(
  env: GithubHostedRunnerEnv = currentEnv(),
): void {
  const result = evaluateGithubHostedRunnerEligibility(env);
  if (!result.eligible) {
    throw new CloudHypervisorUnsupportedHostError(
      result.reason ?? 'Cloud Hypervisor is unsupported on this runner',
    );
  }
}

export function assertSelfHostedRunnerEligibility(env: GithubHostedRunnerEnv = currentEnv()): void {
  const rejection = actionsPlatformRejection(env);
  if (rejection) {
    throw new CloudHypervisorUnsupportedHostError(rejection.reason ?? 'Cloud Hypervisor is unsupported on this runner');
  }
  if (env.runnerEnvironment !== 'self-hosted') {
    throw new CloudHypervisorUnsupportedHostError(
      '--cloud-hypervisor-self-hosted requires a self-hosted GitHub Actions runner',
    );
  }
}
