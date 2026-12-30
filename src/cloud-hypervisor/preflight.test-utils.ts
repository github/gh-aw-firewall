import execa from 'execa';
import type { CloudHypervisorOptions } from '../types/runtime-options';
import { CLOUD_HYPERVISOR_ARTIFACT_RELEASE_TAG } from './artifact-manifest';
import { CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT } from './manager-types';
import type { CloudHypervisorPreflightDependencies } from './preflight';
import { makeCloudHypervisorPreviewConfig } from './test-fixtures.test-utils';

export const digest = 'a'.repeat(64);
export const mockedExeca = execa as jest.MockedFunction<typeof execa>;

export function manifest(): string {
  return JSON.stringify({
    schemaVersion: 1,
    architecture: 'x86_64',
    release: {
      repository: 'github/gh-aw-firewall',
      workflow: 'github/gh-aw-firewall/.github/workflows/release.yml',
      tag: CLOUD_HYPERVISOR_ARTIFACT_RELEASE_TAG,
      sourceCommit: 'b'.repeat(40),
    },
    artifacts: {
      cloudHypervisor: { file: 'cloud-hypervisor', version: '53.0', sha256: digest },
      virtiofsd: { file: 'virtiofsd', version: '1.13.3', sha256: digest },
      kernel: { file: 'vmlinux.bin', version: '6.1.141', sha256: digest },
      rootfs: { file: 'rootfs.ext4', version: CLOUD_HYPERVISOR_ARTIFACT_RELEASE_TAG, sha256: digest },
      supervisor: { file: 'awf-supervisor', version: CLOUD_HYPERVISOR_ARTIFACT_RELEASE_TAG, sha256: digest },
    },
  });
}

export function config(overrides: Partial<CloudHypervisorOptions> = {}): CloudHypervisorOptions {
  return makeCloudHypervisorPreviewConfig({
    kernelPath: '/opt/vmlinux.bin',
    rootfsPath: '/opt/rootfs.ext4',
    supervisorPath: '/opt/awf-supervisor',
    ...overrides,
  });
}

export function dependencies(
  overrides: Partial<CloudHypervisorPreflightDependencies> = {},
): Partial<CloudHypervisorPreflightDependencies> {
  return {
    platform: 'linux',
    arch: 'x64',
    uid: 1000,
    access: jest.fn().mockResolvedValue(undefined),
    lstat: jest.fn().mockResolvedValue({
      isFile: () => true,
      isSymbolicLink: () => false,
      mode: 0o100755,
      size: 1,
      uid: 0,
    }),
    runVersion: jest.fn(async (binaryPath: string) => (
      binaryPath.endsWith('/virtiofsd') ? 'virtiofsd 1.13.3' : 'cloud-hypervisor v53.0'
    )),
    sha256: jest.fn().mockResolvedValue(digest),
    readFile: jest.fn().mockResolvedValue(manifest()),
    createArtifactSnapshot: jest.fn(async (sources) => ({
      directory: `${CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT}/run-test`,
      cloudHypervisorBinary: '/snapshot/cloud-hypervisor',
      virtiofsdBinary: '/snapshot/virtiofsd',
      kernelPath: '/snapshot/vmlinux.bin',
      rootfsPath: '/snapshot/rootfs.ext4',
      supervisorPath: '/snapshot/awf-supervisor',
      ...(sources.rootfsSbomPath ? { rootfsSbomPath: '/snapshot/rootfs.sbom.spdx.json' } : {}),
      ...(sources.manifestPath ? { manifestPath: '/snapshot/manifest.json' } : {}),
      ...(sources.bundlePath
        ? { bundlePath: '/snapshot/manifest.sigstore.jsonl' }
        : {}),
    })),
    createCommonArtifactSnapshot: jest.fn(async (sources) => ({
      directory: `${CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT}/run-common`,
      cloudHypervisorBinary: '/snapshot/cloud-hypervisor',
      virtiofsdBinary: '/snapshot/virtiofsd',
      kernelPath: '/snapshot/vmlinux.bin',
      supervisorPath: '/snapshot/awf-supervisor',
      ...(sources.manifestPath ? { manifestPath: '/snapshot/manifest.json' } : {}),
      ...(sources.bundlePath ? { bundlePath: '/snapshot/manifest.sigstore.jsonl' } : {}),
    })),
    copySparseFile: jest.fn().mockResolvedValue(undefined),
    removeArtifactSnapshot: jest.fn().mockResolvedValue(undefined),
    verifyManifestAttestation: jest.fn().mockResolvedValue(undefined),
    assertToolAvailable: jest.fn(async (tool: string) => `/usr/bin/${tool}`),
    assertHostPolicy: jest.fn().mockResolvedValue(2),
    assertDockerInfrastructure: jest.fn().mockResolvedValue(undefined),
    resolveKvmGid: jest.fn().mockResolvedValue(978),
    ...overrides,
  };
}

export function selfHostedDependencies(files: Record<string, string> = {}) {
  const hostFiles: Record<string, string> = {
    '/etc/os-release': 'ID=ubuntu\nVERSION_ID="24.04"\n',
    '/sys/kernel/security/lsm': 'lockdown,capability,landlock,apparmor\n',
    '/sys/fs/cgroup/cgroup.controllers': 'cpuset cpu io memory pids\n',
    ...files,
  };
  return dependencies({
    readFile: jest.fn(async (file: string) => hostFiles[file] ?? manifest()),
    assertHostCharacterDevice: jest.fn().mockResolvedValue(undefined),
    assertSelfHostedOperatorIdentity: jest.fn(),
  });
}

export function usePreflightTestSetup(): void {
  let originalPath: string | undefined;

  beforeEach(() => {
    originalPath = process.env.PATH;
    mockedExeca.mockReset();
  });

  afterEach(() => {
    delete process.env.SUDO_UID;
    delete process.env.AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS;
    jest.restoreAllMocks();
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
}
