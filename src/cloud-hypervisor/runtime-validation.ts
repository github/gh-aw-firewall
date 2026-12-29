import { getLocalDockerEnv } from '../docker-host';
import type { CloudHypervisorOptions, WrapperConfig } from '../types';
import { CLOUD_HYPERVISOR_MOUNT_POLICIES } from '../types/runtime-options';
import { assertGithubHostedRunnerEligibility, assertSelfHostedRunnerEligibility } from './host-eligibility';
import { isSelfHostedActionsRunner, resolveSelfHostedLocalDockerHost } from '../microvm/self-hosted-runner';
import { assertDevelopmentArtifactBypassAllowed } from './artifact-trust';
import { customRootfsPolicy } from './custom-rootfs';
import {
  isCloudHypervisorAgentAcceptanceWorkflow,
  isCloudHypervisorScriptAcceptanceWorkflow,
} from '../enclave/cloud-hypervisor-script-acceptance';
import { validatePublicEnclaveDebug } from '../enclave/public-debug';
import {
  isCloudHypervisorConformanceAcceptanceWorkflow,
  isCloudHypervisorDailyRegressionWorkflow,
  cloudHypervisorDailyRegressionRejection,
} from '../enclave/cloud-hypervisor-conformance-acceptance';
import { isStandaloneCloudHypervisorServer, validateRunSandboxBackend } from '../enclave/run-backend';

/**
 * Explicit, fail-closed compatibility guards for the Cloud Hypervisor
 * v53.0 microVM runtime. This module enforces security-mode
 * and Docker-host requirements. Enclaves keep their GitHub-hosted eligibility
 * policy; the self-hosted profile is primary-agent-only and is selected
 * automatically on self-hosted Actions runners.
 */

export function isPrimaryCloudHypervisorRuntime(
  config: Pick<WrapperConfig, 'containerRuntime'>,
): boolean {
  return config.containerRuntime === 'cloud-hypervisor';
}

/**
 * Selects the self-hosted primary profile on self-hosted Actions runners, so
 * Cloud Hypervisor attempts execution there with strict checks and no Docker
 * fallback. Enclaves keep the GitHub-hosted gate.
 */
export function applyDetectedSelfHostedCloudHypervisorProfile(
  config: WrapperConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (
    !isPrimaryCloudHypervisorRuntime(config) || !config.cloudHypervisor || config.cloudHypervisor.selfHosted ||
    config.enclaves?.enabled || !isSelfHostedActionsRunner(env)
  ) return false;
  config.cloudHypervisor.selfHosted = true;
  return true;
}

export function usesCloudHypervisorEnclaveRuntime(
  config: Pick<WrapperConfig, 'enclaves'>,
): boolean {
  const executors = config.enclaves?.executors;
  return Boolean(
    (executors?.script.enabled && executors.script.runtime === 'cloud-hypervisor')
    || (executors?.agent.enabled && executors.agent.runtime === 'cloud-hypervisor')
    || (config.enclaves?.server?.enabled && (
      config.enclaves.server.runtime === 'cloud-hypervisor'
      || config.enclaves.server.browser?.runtime === 'cloud-hypervisor'
    )),
  );
}

export function requiresCloudHypervisorInfrastructure(
  config: Pick<WrapperConfig, 'containerRuntime' | 'enclaves'>,
): boolean {
  return isPrimaryCloudHypervisorRuntime(config) || usesCloudHypervisorEnclaveRuntime(config);
}

function usesCloudHypervisorAgentRuntime(config: Pick<WrapperConfig, 'enclaves'>): boolean {
  const agent = config.enclaves?.executors.agent;
  return Boolean(agent?.enabled && agent.runtime === 'cloud-hypervisor');
}

export function assertCloudHypervisorSelection(config: WrapperConfig): void {
  if (config.cloudHypervisor) {
    customRootfsPolicy(config.cloudHypervisor, isPrimaryCloudHypervisorRuntime(config) && !config.enclaves?.enabled);
  }
  assertUnifiedWorkloadBackend(config);
  const debugErrors = validatePublicEnclaveDebug(config);
  if (debugErrors.length) throw new Error(debugErrors.join('; '));
  const required = requiresCloudHypervisorInfrastructure(config);
  if (config.cloudHypervisor && !required) {
    throw new Error(
      'Cloud Hypervisor options require either --container-runtime cloud-hypervisor '
      + 'or an enclaves[].runtime of "cloud-hypervisor"',
    );
  }
  if (required && !config.cloudHypervisor) {
    throw new Error(
      'Cloud Hypervisor workload selection requires top-level cloudHypervisor runtime configuration',
    );
  }
}

export function assertCloudHypervisorRuntimeCompatibility(
  config: WrapperConfig,
  cloudHypervisor = requireCloudHypervisorConfig(config),
): void {
  if (!cloudHypervisor.previewEnabled) {
    throw new Error(
      'Cloud Hypervisor workload execution requires explicit --cloud-hypervisor-preview opt-in',
    );
  }
  if (!CLOUD_HYPERVISOR_MOUNT_POLICIES.includes(cloudHypervisor.mountPolicy)) {
    throw new Error(
      'Cloud Hypervisor mount policy must be "workspace-only" or "workspace-and-tool-cache"',
    );
  }
  if (!config.networkIsolation || config.legacySecurity) {
    throw new Error('Cloud Hypervisor preview requires strict --network-isolation security');
  }
  if (
    (isPrimaryCloudHypervisorRuntime(config) || usesCloudHypervisorAgentRuntime(config))
    && !config.enableApiProxy
  ) {
    throw new Error('Cloud Hypervisor preview requires API proxy credential isolation');
  }
  const custom = customRootfsPolicy(cloudHypervisor, isPrimaryCloudHypervisorRuntime(config) && !config.enclaves?.enabled);
  assertCloudHypervisorPreSecurityCompatibility(config);
  const needsRootfs = isPrimaryCloudHypervisorRuntime(config)
    || config.enclaves?.server?.runtime === 'cloud-hypervisor';
  if (!cloudHypervisor.kernelPath ||
      (needsRootfs && !cloudHypervisor.rootfsPath && !custom) ||
      !cloudHypervisor.supervisorPath) {
    throw new Error(
      needsRootfs
        ? 'Cloud Hypervisor preview requires explicit kernel, rootfs, and guest supervisor artifacts'
        : 'Cloud Hypervisor enclave preview requires explicit kernel and guest supervisor artifacts',
    );
  }
  if (cloudHypervisor.developmentAllowUnattestedArtifacts) {
    if (!isPrimaryCloudHypervisorRuntime(config)) {
      throw new Error('Cloud Hypervisor enclaves require attested common artifacts');
    }
    assertDevelopmentArtifactBypassAllowed();
    const digests = cloudHypervisor.sha256;
    if (
      !digests?.cloudHypervisor ||
      !digests.virtiofsd ||
      !digests.kernel ||
      !digests.rootfs ||
      !digests.supervisor
    ) {
      throw new Error(
        'Cloud Hypervisor development artifact bypass requires SHA-256 digests for all five artifacts',
      );
    }
  } else if (
    !cloudHypervisor.artifactManifestPath ||
    !cloudHypervisor.artifactManifestBundlePath ||
    !cloudHypervisor.artifactReleaseTag
  ) {
    throw new Error(
      'Cloud Hypervisor preview requires an artifact manifest, attestation bundle, and expected release tag',
    );
  } else if (cloudHypervisor.sha256) {
    throw new Error(
      'Caller-supplied Cloud Hypervisor SHA-256 values are accepted only by the explicit development artifact bypass',
    );
  }
  if (cloudHypervisor.selfHosted) {
    assertSelfHostedRunnerEligibility();
  } else {
    assertGithubHostedRunnerEligibility();
  }
}

export function assertCloudHypervisorPreSecurityCompatibility(config: WrapperConfig): void {
  assertUnifiedWorkloadBackend(config);
  const primaryCloudHypervisor = isPrimaryCloudHypervisorRuntime(config);
  if (config.cloudHypervisor?.selfHosted) {
    if (!primaryCloudHypervisor || config.enclaves?.enabled) {
      throw new Error('Self-hosted Cloud Hypervisor requires a Cloud Hypervisor primary agent without enclaves');
    }
    if (config.cloudHypervisor.developmentAllowUnattestedArtifacts) {
      throw new Error('Self-hosted Cloud Hypervisor requires attested release artifacts');
    }
    resolveSelfHostedLocalDockerHost(config.awfDockerHost, 'Cloud Hypervisor');
  }
  if (config.networkIsolation === false) {
    throw new Error('Cloud Hypervisor preview cannot disable --network-isolation');
  }
  if (
    config.enableDind ||
    config.dockerHostPathPrefix ||
    config.runnerTopology === 'arc-dind'
  ) {
    throw new Error('Cloud Hypervisor preview does not support Docker-in-Docker or split filesystems');
  }
  if (config.enableHostAccess || config.allowHostPorts || config.allowHostServicePorts) {
    throw new Error('Cloud Hypervisor preview does not support host access');
  }
  if (primaryCloudHypervisor && config.volumeMounts?.length) {
    throw new Error('Cloud Hypervisor preview does not support additional host volume mounts');
  }
  if (config.difcProxyHost) {
    throw new Error('Cloud Hypervisor preview does not yet support DIFC proxies');
  }
  if (
    primaryCloudHypervisor
    && config.enclaves?.enabled
    && !isStandaloneCloudHypervisorServer(config.enclaves)
    && !isCloudHypervisorScriptAcceptanceWorkflow(config)
    && !isCloudHypervisorAgentAcceptanceWorkflow(config)
    && !isCloudHypervisorConformanceAcceptanceWorkflow(config)
    && !isCloudHypervisorDailyRegressionWorkflow(config)
  ) {
    const rejection = cloudHypervisorDailyRegressionRejection(config);
    const error = new Error(
      'Cloud Hypervisor primary-agent execution with enclaves is reserved until the '
      + 'real end-to-end isolation acceptance completes; no runtime fallback is permitted',
    );
    if (rejection) Object.assign(error, { code: rejection });
    throw error;
  }
  if (primaryCloudHypervisor && config.dnsOverHttps) {
    throw new Error('Cloud Hypervisor preview does not support DNS-over-HTTPS');
  }
  if (primaryCloudHypervisor && config.tty) {
    throw new Error('Cloud Hypervisor preview guest supervisor does not support --tty');
  }
  const dockerHost = config.awfDockerHost ?? getLocalDockerEnv().DOCKER_HOST;
  if (dockerHost && !dockerHost.startsWith('unix://')) {
    throw new Error(
      'Cloud Hypervisor preview requires a local Unix-socket Docker daemon so its bridge is host-visible',
    );
  }
}

function assertUnifiedWorkloadBackend(config: WrapperConfig): void {
  const errors = config.enclaves
    ? validateRunSandboxBackend(config.containerRuntime, config.enclaves)
    : [];
  if (errors.length) throw new Error(errors.join('; '));
}

export function requireCloudHypervisorConfig(config: WrapperConfig): CloudHypervisorOptions {
  if (!requiresCloudHypervisorInfrastructure(config) || !config.cloudHypervisor) {
    throw new Error('Cloud Hypervisor backend resolved without Cloud Hypervisor runtime configuration');
  }
  return config.cloudHypervisor;
}
