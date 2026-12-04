import type { AwfFileConfig } from '../config-file';

export function mapNvxConfig(config: AwfFileConfig['nvx']): Record<string, unknown> {
  return {
    nvxPreview: config?.previewEnabled,
    nvxMountPolicy: config?.mountPolicy,
    nvxLayer: config?.layerPath,
    nvxArtifactManifest: config?.artifactManifestPath,
    nvxArtifactManifestBundle: config?.artifactManifestBundlePath,
    nvxSignerWorkflow: config?.signerWorkflow,
    nvxOpenvmm: config?.openvmmPath,
    nvxKernel: config?.kernelPath,
    nvxInitramfs: config?.initramfsPath,
    nvxMemoryMib: config?.memoryMib,
    nvxMemoryMaxBytes: config?.memoryMaxBytes,
    nvxPidsMax: config?.pidsMax,
    nvxScratchBytes: config?.scratchBytes,
  };
}
