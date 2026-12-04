import { mapNvxConfig } from './nvx';

describe('mapNvxConfig', () => {
  it('maps runtime paths and preserves numeric values', () => {
    expect(mapNvxConfig({
      previewEnabled: false,
      mountPolicy: 'workspace-only',
      layerPath: '/layer',
      artifactManifestPath: '/manifest',
      artifactManifestBundlePath: '/bundle',
      signerWorkflow: 'example/repo/build',
      openvmmPath: '/openvmm',
      kernelPath: '/kernel',
      initramfsPath: '/initramfs',
      memoryMib: 1024,
      memoryMaxBytes: 2048,
      pidsMax: 10,
      scratchBytes: 0,
    })).toStrictEqual({
      nvxPreview: false,
      nvxMountPolicy: 'workspace-only',
      nvxLayer: '/layer',
      nvxArtifactManifest: '/manifest',
      nvxArtifactManifestBundle: '/bundle',
      nvxSignerWorkflow: 'example/repo/build',
      nvxOpenvmm: '/openvmm',
      nvxKernel: '/kernel',
      nvxInitramfs: '/initramfs',
      nvxMemoryMib: 1024,
      nvxMemoryMaxBytes: 2048,
      nvxPidsMax: 10,
      nvxScratchBytes: 0,
    });
  });

  it('leaves missing fields undefined', () => {
    const result = mapNvxConfig(undefined);
    expect(result).toHaveProperty('nvxPreview', undefined);
    expect(Object.values(result).every(value => value === undefined)).toBe(true);
    expect(mapNvxConfig({})).toStrictEqual(result);
  });
});
