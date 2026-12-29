import type { AwfFileConfig } from '../config-file';

export function mapCloudHypervisorConfig(config: AwfFileConfig['cloudHypervisor']): Record<string, unknown> {
  return {
    cloudHypervisorPreview: config?.previewEnabled,
    cloudHypervisorSelfHosted: config?.selfHosted,
    cloudHypervisorEnclaveDebugPublic: config?.enclaveDebugPublic,
    cloudHypervisorMountPolicy: config?.mountPolicy,
    cloudHypervisorBinary: config?.cloudHypervisorBinary,
    cloudHypervisorKernel: config?.kernelPath,
    cloudHypervisorRootfs: config?.rootfsPath,
    cloudHypervisorCustomRootfs: config?.customRootfsPath,
    cloudHypervisorCustomRootfsSha256: config?.customRootfsSha256,
    cloudHypervisorCustomRootfsAttestationRepo: config?.customRootfsAttestationRepo,
    cloudHypervisorCustomRootfsSignerWorkflow: config?.customRootfsSignerWorkflow,
    cloudHypervisorSupervisor: config?.supervisorPath,
    cloudHypervisorArtifactManifest: config?.artifactManifestPath,
    cloudHypervisorArtifactManifestBundle: config?.artifactManifestBundlePath,
    cloudHypervisorArtifactReleaseTag: config?.artifactReleaseTag,
    cloudHypervisorDevelopmentAllowUnattestedArtifacts:
      config?.developmentAllowUnattestedArtifacts,
    cloudHypervisorVcpus: config?.vcpuCount,
    cloudHypervisorMemoryMib: config?.memoryMib,
    cloudHypervisorScratchMib: config?.scratchMib,
    cloudHypervisorApiTimeoutMs: config?.apiTimeoutMs,
    cloudHypervisorBinarySha256: config?.sha256?.cloudHypervisor,
    cloudHypervisorVirtiofsdSha256: config?.sha256?.virtiofsd,
    cloudHypervisorKernelSha256: config?.sha256?.kernel,
    cloudHypervisorRootfsSha256: config?.sha256?.rootfs,
    cloudHypervisorSupervisorSha256: config?.sha256?.supervisor,
  };
}
