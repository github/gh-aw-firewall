import type { WrapperConfig } from '../types';
import {
  CLOUD_HYPERVISOR_DEFAULT_API_TIMEOUT_MS,
  CLOUD_HYPERVISOR_DEFAULT_BINARY,
  CLOUD_HYPERVISOR_DEFAULT_MOUNT_POLICY,
  CLOUD_HYPERVISOR_DEFAULT_MEMORY_MIB,
  CLOUD_HYPERVISOR_DEFAULT_VCPU_COUNT,
  CLOUD_HYPERVISOR_MOUNT_POLICIES,
  type CloudHypervisorMountPolicy,
} from '../types/runtime-options';
import type { ParsedCliOptions } from './parsed-cli-options';
import { parsePositiveIntegerOption } from './parse-positive-integer-option';

function hasCloudHypervisorOptions(options: ParsedCliOptions): boolean {
  return options.cloudHypervisorPreview === true
    || options.cloudHypervisorSelfHosted === true
    || options.cloudHypervisorDevelopmentAllowUnattestedArtifacts === true
    || options.cloudHypervisorEnclaveDebugPublic === true
    || ([
      'cloudHypervisorMountPolicy',
      'cloudHypervisorBinary',
      'cloudHypervisorKernel',
      'cloudHypervisorRootfs',
      'cloudHypervisorCustomRootfs',
      'cloudHypervisorCustomRootfsSha256',
      'cloudHypervisorCustomRootfsAttestationRepo',
      'cloudHypervisorCustomRootfsSignerWorkflow',
      'cloudHypervisorSupervisor',
      'cloudHypervisorArtifactManifest',
      'cloudHypervisorArtifactManifestBundle',
      'cloudHypervisorArtifactReleaseTag',
      'cloudHypervisorVcpus',
      'cloudHypervisorMemoryMib',
      'cloudHypervisorScratchMib',
      'cloudHypervisorApiTimeoutMs',
      'cloudHypervisorBinarySha256',
      'cloudHypervisorVirtiofsdSha256',
      'cloudHypervisorKernelSha256',
      'cloudHypervisorRootfsSha256',
      'cloudHypervisorSupervisorSha256',
    ] as const).some((key) => options[key] !== undefined);
}

/**
 * Builds the Cloud Hypervisor microVM runtime config (artifacts/digests
 * plus vcpu/memory/timeout settings). `--container-runtime cloud-hypervisor`
 * requires explicit
 * `--cloud-hypervisor-preview` opt-in and full artifact/digest
 * configuration, enforced by
 * `assertCloudHypervisorRuntimeCompatibility` in
 * `src/cloud-hypervisor/runtime-validation.ts`.
 */
export function buildCloudHypervisorConfig(
  options: ParsedCliOptions,
): WrapperConfig['cloudHypervisor'] {
  const selected = options.containerRuntime === 'cloud-hypervisor';
  const configured = hasCloudHypervisorOptions(options);
  if (!selected && !configured) return undefined;

  const sha256 = {
    cloudHypervisor: options.cloudHypervisorBinarySha256,
    virtiofsd: options.cloudHypervisorVirtiofsdSha256,
    kernel: options.cloudHypervisorKernelSha256,
    rootfs: options.cloudHypervisorRootfsSha256,
    supervisor: options.cloudHypervisorSupervisorSha256,
  };

  return {
    previewEnabled: options.cloudHypervisorPreview === true,
    ...(options.cloudHypervisorSelfHosted === true ? { selfHosted: true } : {}),
    mountPolicy: parseCloudHypervisorMountPolicy(options.cloudHypervisorMountPolicy),
    cloudHypervisorBinary:
      options.cloudHypervisorBinary ?? CLOUD_HYPERVISOR_DEFAULT_BINARY,
    kernelPath: options.cloudHypervisorKernel,
    rootfsPath: options.cloudHypervisorRootfs,
    customRootfsPath: options.cloudHypervisorCustomRootfs,
    customRootfsSha256: options.cloudHypervisorCustomRootfsSha256,
    customRootfsAttestationRepo: options.cloudHypervisorCustomRootfsAttestationRepo,
    customRootfsSignerWorkflow: options.cloudHypervisorCustomRootfsSignerWorkflow,
    supervisorPath: options.cloudHypervisorSupervisor,
    artifactManifestPath: options.cloudHypervisorArtifactManifest,
    artifactManifestBundlePath:
      options.cloudHypervisorArtifactManifestBundle,
    artifactReleaseTag: options.cloudHypervisorArtifactReleaseTag,
    developmentAllowUnattestedArtifacts:
      options.cloudHypervisorDevelopmentAllowUnattestedArtifacts === true,
    ...(options.cloudHypervisorEnclaveDebugPublic !== undefined
      ? { enclaveDebugPublic: options.cloudHypervisorEnclaveDebugPublic === true }
      : {}),
    vcpuCount: parsePositiveIntegerOption(
      options.cloudHypervisorVcpus,
      '--cloud-hypervisor-vcpus',
      CLOUD_HYPERVISOR_DEFAULT_VCPU_COUNT,
    ),
    memoryMib: parsePositiveIntegerOption(
      options.cloudHypervisorMemoryMib,
      '--cloud-hypervisor-memory-mib',
      CLOUD_HYPERVISOR_DEFAULT_MEMORY_MIB,
    ),
    ...(options.cloudHypervisorScratchMib !== undefined
      ? { scratchMib: parseCloudHypervisorScratchMib(options.cloudHypervisorScratchMib) }
      : {}),
    apiTimeoutMs: parsePositiveIntegerOption(
      options.cloudHypervisorApiTimeoutMs,
      '--cloud-hypervisor-api-timeout-ms',
      CLOUD_HYPERVISOR_DEFAULT_API_TIMEOUT_MS,
    ),
    sha256: Object.values(sha256).some((value) => value !== undefined)
      ? sha256
      : undefined,
  };
}

function parseCloudHypervisorMountPolicy(value: unknown): CloudHypervisorMountPolicy {
  const policy = value ?? CLOUD_HYPERVISOR_DEFAULT_MOUNT_POLICY;
  if (
    typeof policy !== 'string' ||
    !CLOUD_HYPERVISOR_MOUNT_POLICIES.includes(policy as CloudHypervisorMountPolicy)
  ) {
    throw new Error(
      '--cloud-hypervisor-mount-policy must be "workspace-only" or "workspace-and-tool-cache"',
    );
  }
  return policy as CloudHypervisorMountPolicy;
}

function parseCloudHypervisorScratchMib(value: unknown): number {
  const parsed = parsePositiveIntegerOption(value, '--cloud-hypervisor-scratch-mib', 1);
  if (parsed > 0xffffffff) {
    throw new Error('--cloud-hypervisor-scratch-mib must be at most 4294967295');
  }
  return parsed;
}
