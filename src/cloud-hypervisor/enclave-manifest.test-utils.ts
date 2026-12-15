export function releaseIdentity(tag: string) {
  return {
    repository: 'github/gh-aw-firewall',
    workflow: 'github/gh-aw-firewall/.github/workflows/release.yml',
    tag,
    sourceCommit: 'b'.repeat(40),
  };
}

export function compatibilityFor(tag: string) {
  return {
    cloudHypervisorVersion: '53.0',
    kernelVersion: '6.1.141',
    supervisorVersion: tag,
  };
}

export function buildEnclaveRootfsManifest<T extends Record<string, unknown>>(tag: string, overrides: T) {
  return {
    schemaVersion: 1,
    artifactType: 'awf-cloud-hypervisor-enclave-rootfs-set',
    architecture: 'x86_64',
    release: releaseIdentity(tag),
    compatibility: compatibilityFor(tag),
    ...overrides,
  };
}
