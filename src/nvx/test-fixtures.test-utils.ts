import {
  NVX_ARTIFACT_RELEASE_TAG,
  NVX_ARTIFACT_REPOSITORY,
  NVX_ARTIFACT_SIGNER_WORKFLOW,
  NVX_COMMIT,
  NVX_OPENVMM_COMMIT,
  NVX_RELEASE_TAG,
  type NvxTrustedArtifactName,
} from './artifact-manifest';

export function buildNvxArtifactManifest(
  digests: Partial<Record<NvxTrustedArtifactName, string>> = {},
) {
  return {
    schemaVersion: 2,
    release: {
      repository: NVX_ARTIFACT_REPOSITORY,
      workflow: NVX_ARTIFACT_SIGNER_WORKFLOW,
      tag: NVX_ARTIFACT_RELEASE_TAG,
      sourceCommit: 'a'.repeat(40),
    },
    upstream: {
      releaseTag: NVX_RELEASE_TAG,
      nvxCommit: NVX_COMMIT,
      openvmmCommit: NVX_OPENVMM_COMMIT,
    },
    architecture: 'x86_64',
    artifacts: {
      nvx: { file: 'nvx', sizeBytes: 100, sha256: digests.nvx ?? '1'.repeat(64) },
      openvmm: { file: 'openvmm', sizeBytes: 100, sha256: digests.openvmm ?? '2'.repeat(64) },
      kernel: { file: 'vmlinux', sizeBytes: 100, sha256: digests.kernel ?? '3'.repeat(64) },
      initramfs: { file: 'initramfs.cpio.gz', sizeBytes: 100, sha256: digests.initramfs ?? '4'.repeat(64) },
    },
  };
}
