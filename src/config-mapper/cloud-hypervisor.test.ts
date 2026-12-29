import { mapCloudHypervisorConfig } from './cloud-hypervisor';

describe('mapCloudHypervisorConfig', () => {
  it('maps runtime paths, numeric controls, flags, and artifact digests', () => {
    expect(mapCloudHypervisorConfig({
      previewEnabled: false,
      selfHosted: false,
      enclaveDebugPublic: false,
      mountPolicy: 'workspace-only',
      cloudHypervisorBinary: '/bin/cloud-hypervisor',
      kernelPath: '/kernel',
      rootfsPath: '/rootfs',
      customRootfsPath: '/custom.ext4',
      customRootfsSha256: 'a'.repeat(64),
      customRootfsAttestationRepo: 'octo/images',
      customRootfsSignerWorkflow: 'octo/images/.github/workflows/build.yml',
      supervisorPath: '/supervisor',
      artifactManifestPath: '/manifest',
      artifactManifestBundlePath: '/bundle',
      artifactReleaseTag: 'v1',
      developmentAllowUnattestedArtifacts: false,
      vcpuCount: 2,
      memoryMib: 1024,
      scratchMib: 0,
      apiTimeoutMs: 1000,
      sha256: {
        cloudHypervisor: 'binary-digest',
        virtiofsd: 'virtiofsd-digest',
        kernel: 'kernel-digest',
        rootfs: 'rootfs-digest',
        supervisor: 'supervisor-digest',
      },
    })).toStrictEqual({
      cloudHypervisorPreview: false,
      cloudHypervisorSelfHosted: false,
      cloudHypervisorEnclaveDebugPublic: false,
      cloudHypervisorMountPolicy: 'workspace-only',
      cloudHypervisorBinary: '/bin/cloud-hypervisor',
      cloudHypervisorKernel: '/kernel',
      cloudHypervisorRootfs: '/rootfs',
      cloudHypervisorCustomRootfs: '/custom.ext4',
      cloudHypervisorCustomRootfsSha256: 'a'.repeat(64),
      cloudHypervisorCustomRootfsAttestationRepo: 'octo/images',
      cloudHypervisorCustomRootfsSignerWorkflow: 'octo/images/.github/workflows/build.yml',
      cloudHypervisorSupervisor: '/supervisor',
      cloudHypervisorArtifactManifest: '/manifest',
      cloudHypervisorArtifactManifestBundle: '/bundle',
      cloudHypervisorArtifactReleaseTag: 'v1',
      cloudHypervisorDevelopmentAllowUnattestedArtifacts: false,
      cloudHypervisorVcpus: 2,
      cloudHypervisorMemoryMib: 1024,
      cloudHypervisorScratchMib: 0,
      cloudHypervisorApiTimeoutMs: 1000,
      cloudHypervisorBinarySha256: 'binary-digest',
      cloudHypervisorVirtiofsdSha256: 'virtiofsd-digest',
      cloudHypervisorKernelSha256: 'kernel-digest',
      cloudHypervisorRootfsSha256: 'rootfs-digest',
      cloudHypervisorSupervisorSha256: 'supervisor-digest',
    });
  });

  it('handles absent nested digests', () => {
    const result = mapCloudHypervisorConfig(undefined);
    expect(result).toHaveProperty('cloudHypervisorBinarySha256', undefined);
    expect(Object.values(result).every(value => value === undefined)).toBe(true);
    expect(mapCloudHypervisorConfig({ sha256: {} })).toStrictEqual(result);
  });
});
