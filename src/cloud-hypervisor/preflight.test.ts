import { constants } from 'fs';
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import execa from 'execa';
import * as os from 'os';
import * as path from 'path';
import type { WrapperConfig } from '../types';
import type { CloudHypervisorOptions } from '../types/runtime-options';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import {
  assertEnclaveStartupChecklistComplete, getEnclaveStartupProgress, updateEnclaveStartupProgress,
} from '../enclave/startup-progress';
import { CLOUD_HYPERVISOR_ARTIFACT_RELEASE_TAG } from './artifact-manifest';
import { CloudHypervisorUnsupportedHostError } from './errors';
import { CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT } from './manager-types';
import {
  HostPreflightReporter, type HostPreflightProgress, type HostPreflightCheck,
} from './host-preflight-progress';
import { schema } from './host-preflight-schema';
import { makeCloudHypervisorPreviewConfig } from './test-fixtures.test-utils';
import {
  calculateSha256,
  cloudHypervisorPreflightTestHelpers,
  parseCloudHypervisorVersion,
  parseVirtiofsdVersion,
  runCloudHypervisorPreflight,
  runCloudHypervisorCommonPreflight,
  VIRTIOFSD_RELEASE_VERSION,
  type CloudHypervisorPreflightDependencies,
} from './preflight';

jest.mock('execa');

const digest = 'a'.repeat(64);
const mockedExeca = execa as jest.MockedFunction<typeof execa>;

function manifest(): string {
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

function config(overrides: Partial<CloudHypervisorOptions> = {}): CloudHypervisorOptions {
  return makeCloudHypervisorPreviewConfig({
    kernelPath: '/opt/vmlinux.bin',
    rootfsPath: '/opt/rootfs.ext4',
    supervisorPath: '/opt/awf-supervisor',
    ...overrides,
  });
}

function dependencies(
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

function selfHostedDependencies(files: Record<string, string> = {}) {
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

describe('Cloud Hypervisor preflight (foundation only)', () => {
  const custom = config({
    customRootfsPath: '/opt/custom.ext4',
    customRootfsSha256: 'b'.repeat(64),
    customRootfsAttestationRepo: 'octo/images',
    customRootfsSignerWorkflow: 'octo/images/.github/workflows/build.yml',
  });

  it('verifies the custom snapshot independently of the release rootfs and SBOM', async () => {
    const release = JSON.parse(manifest());
    release.artifacts.rootfs.sbom = { file: 'rootfs.sbom.spdx.json', sha256: digest };
    const deps = dependencies({
      readFile: jest.fn().mockResolvedValue(JSON.stringify(release)),
      sha256: jest.fn(async file => file === '/snapshot/rootfs.ext4' ? custom.customRootfsSha256! : digest),
    });
    mockedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: 'gh version 2.102.0 (2026-01-01)' } as never)
      .mockResolvedValueOnce({ exitCode: 0 } as never);
    const result = await runCloudHypervisorPreflight(custom, deps);
    expect(deps.access).toHaveBeenCalledWith('/opt/custom.ext4', constants.R_OK);
    expect(deps.createArtifactSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ rootfsPath: '/opt/custom.ext4' }), expect.any(Function),
    );
    expect(deps.lstat).not.toHaveBeenCalledWith('/opt/rootfs.sbom.spdx.json');
    expect(deps.verifyManifestAttestation).toHaveBeenCalledTimes(1);
    expect(mockedExeca).toHaveBeenCalledWith('/usr/bin/gh', [
      'attestation', 'verify', '/snapshot/rootfs.ext4', '--repo', 'octo/images',
      '--signer-workflow', 'octo/images/.github/workflows/build.yml', '--deny-self-hosted-runners',
    ], expect.objectContaining({ timeout: 30 * 60_000 }));
    expect(result.rootfsPath).toBe('/snapshot/rootfs.ext4');
    expect(result.artifactDigests).toEqual({
      cloudHypervisor: digest, virtiofsd: digest, kernel: digest, supervisor: digest,
      rootfs: custom.customRootfsSha256,
    });
    expect(deps.sha256).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['rootfs.ext4', /rootfs SHA-256 mismatch/],
    ['cloud-hypervisor', /binary SHA-256 mismatch/],
    ['virtiofsd', /virtiofsd binary SHA-256 mismatch/],
    ['vmlinux.bin', /kernel SHA-256 mismatch/],
    ['awf-supervisor', /supervisor SHA-256 mismatch/],
  ] as const)('rejects a modified %s snapshot with a custom guest', async (name, error) => {
    const deps = dependencies({
      sha256: jest.fn(async file => file === `/snapshot/${name}` ? 'c'.repeat(64)
        : file === '/snapshot/rootfs.ext4' ? custom.customRootfsSha256! : digest),
    });
    mockedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: 'gh version 2.102.0 (2026-01-01)' } as never)
      .mockResolvedValueOnce({ exitCode: 0 } as never);
    await expect(runCloudHypervisorPreflight(custom, deps)).rejects.toThrow(error);
    expect(deps.removeArtifactSnapshot).toHaveBeenCalledTimes(1);
    expect(deps.assertDockerInfrastructure).not.toHaveBeenCalled();
  });

  it('removes an unverified custom snapshot before any filesystem preparation', async () => {
    const records: HostPreflightProgress[] = [];
    const deps = dependencies({ onHostPreflight: value => records.push(value) });
    mockedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: 'gh version 2.102.0 (2026-01-01)' } as never)
      .mockResolvedValueOnce({ exitCode: 1, stderr: 'wrong signer' } as never);
    await expect(runCloudHypervisorPreflight(custom, deps)).rejects.toThrow(/custom.ext4 attestation failed.*wrong signer/);
    expect(records[records.length - 1]?.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'manifest-attestation', result: 'passed' }),
      expect.objectContaining({ id: 'rootfs-attestation', result: 'failed', reason: 'attestation-failed' }),
    ]));
    expect(deps.removeArtifactSnapshot).toHaveBeenCalledTimes(1);
    expect(deps.runVersion).not.toHaveBeenCalled();
    expect(deps.assertDockerInfrastructure).not.toHaveBeenCalled();
  });

  it.each([
    ['gh version 2.101.0 (2026-01-01)', 0],
    ['gh version 2.102.0-rc.1 (2026-01-01)', 0],
    ['unrecognized', 0],
    ['gh version 2.102.0 (2026-01-01)', 1],
  ])('rejects unsafe or invalid gh version output %s (exit %i)', async (stdout, exitCode) => {
    const deps = dependencies();
    mockedExeca.mockResolvedValueOnce({ exitCode, stdout } as never);
    await expect(runCloudHypervisorPreflight(custom, deps)).rejects.toThrow(/requires GitHub CLI 2\.102\.0 or newer/);
    expect(mockedExeca).not.toHaveBeenCalledWith('/usr/bin/gh', expect.arrayContaining(['attestation']), expect.anything());
    expect(deps.removeArtifactSnapshot).toHaveBeenCalledTimes(1);
  });

  it.each(['2.102.1', '2.103.0', '3.0.0'])('accepts supported gh version %s', async version => {
    const deps = dependencies({
      sha256: jest.fn(async file => file === '/snapshot/rootfs.ext4' ? custom.customRootfsSha256! : digest),
    });
    mockedExeca.mockResolvedValueOnce({ exitCode: 0, stdout: `gh version ${version} (2026-01-01)` } as never)
      .mockResolvedValueOnce({ exitCode: 0 } as never);
    await expect(runCloudHypervisorPreflight(custom, deps)).resolves.toMatchObject({ rootfsPath: '/snapshot/rootfs.ext4' });
  });

  it('rejects custom guest options in common enclave preflight', async () => {
    const deps = dependencies();
    await expect(runCloudHypervisorCommonPreflight(custom, deps)).rejects.toThrow(/without enclaves/);
    expect(deps.createCommonArtifactSnapshot).not.toHaveBeenCalled();
  });

  it('requires release attestation and host device opens on the self-hosted profile', async () => {
    const deps = selfHostedDependencies();
    await expect(runCloudHypervisorPreflight(config({ selfHosted: true }), deps)).resolves.toMatchObject({
      cgroupVersion: 2,
    });
    expect(deps.verifyManifestAttestation).toHaveBeenCalledTimes(1);
    expect(deps.assertHostCharacterDevice).toHaveBeenNthCalledWith(1, '/dev/kvm');
    expect(deps.assertHostCharacterDevice).toHaveBeenNthCalledWith(2, '/dev/net/tun');
    expect(deps.assertDockerInfrastructure).toHaveBeenCalledWith('/usr/bin/docker', expect.anything(), true);
    expect(deps.assertSelfHostedOperatorIdentity).toHaveBeenCalledTimes(1);
  });

  it('rejects an unsupported operator identity before accessing artifacts', async () => {
    const deps = selfHostedDependencies();
    jest.mocked(deps.assertSelfHostedOperatorIdentity!).mockImplementation(() => { throw new Error('remapped identity'); });
    await expect(runCloudHypervisorPreflight(config({ selfHosted: true }), deps)).rejects.toThrow('remapped identity');
    expect(deps.createArtifactSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    ['/etc/os-release', 'ID=debian\nVERSION_ID="24.04"\n', /requires Ubuntu 24\.04/],
    ['/etc/os-release', 'ID=ubuntu\nVERSION_ID="26.04"\n', /requires Ubuntu 24\.04/],
    ['/sys/kernel/security/lsm', 'lockdown,capability,apparmor\n', /requires enabled Landlock/],
    ['/sys/fs/cgroup/cgroup.controllers', 'cpu memory\n', /requires cgroup v2 CPU, memory, and PID/],
  ] as const)('rejects invalid self-hosted capability %s (%#)', async (file, content, reason) => {
    const deps = selfHostedDependencies({ [file]: content });
    await expect(runCloudHypervisorPreflight(config({ selfHosted: true }), deps)).rejects.toThrow(reason);
    expect(deps.assertDockerInfrastructure).not.toHaveBeenCalled();
    expect(deps.removeArtifactSnapshot).toHaveBeenCalledTimes(1);
  });

  it('reports an unusable self-hosted device before Docker and removes the snapshot', async () => {
    const failure = Object.assign(new Error('Cannot open TUN'), { code: 'EPERM' });
    const deps = {
      ...selfHostedDependencies(),
      assertHostCharacterDevice: jest.fn(async (device: string) => {
        if (device === '/dev/net/tun') throw failure;
      }),
    };
    await expect(runCloudHypervisorPreflight(config({ selfHosted: true }), deps)).rejects.toBe(failure);
    expect(deps.assertDockerInfrastructure).not.toHaveBeenCalled();
    expect(deps.removeArtifactSnapshot).toHaveBeenCalledTimes(1);
  });

  it.each(['common', 'primary', 'development'] as const)(
    'preserves the complete %s preflight check sequence',
    async (profile) => {
      const steps: string[] = [];
      const report = new HostPreflightReporter('bounded-runtime');
      const attempt = report.attempt.bind(report);
      const notRequired = report.notRequired.bind(report);
      jest.spyOn(report, 'attempt').mockImplementation((id) => {
        steps.push(id);
        attempt(id);
      });
      jest.spyOn(report, 'notRequired').mockImplementation((id) => {
        steps.push(`${id}:not-required`);
        notRequired(id);
      });
      const common = profile === 'common';
      const development = profile === 'development';
      if (development) {
        process.env.AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS = '1';
      }
      const deps = dependencies({ hostPreflightReporter: report });
      const options = config(development ? {
        developmentAllowUnattestedArtifacts: true,
        sha256: {
          cloudHypervisor: digest, virtiofsd: digest, kernel: digest, rootfs: digest, supervisor: digest,
        },
      } : {});
      if (common) await runCloudHypervisorCommonPreflight(options, deps);
      else await runCloudHypervisorPreflight(options, deps);

      expect(steps).toEqual([
        'operator-identity', 'artifact-configuration', 'cloud-hypervisor-trust', 'virtiofsd-trust',
        'tool-getent', 'tool-getfacl', 'tool-groupdel', 'tool-id', 'tool-ip', 'tool-nft',
        'tool-sysctl', 'tool-flock', 'tool-mke2fs', 'tool-debugfs', 'tool-e2fsck',
        'tool-rsync', 'tool-mount', 'tool-umount', 'tool-setfacl', 'tool-setpriv',
        'tool-useradd', 'tool-userdel',
        'kernel-trust', common ? 'rootfs-trust:not-required' : 'rootfs-trust', 'supervisor-trust',
        ...(development ? [] : ['manifest-trust', 'bundle-trust']),
        common || development ? 'sbom-trust:not-required' : 'sbom-trust',
        'artifact-snapshot', 'rootfs-attestation:not-required',
        ...(development ? [] : ['tool-gh', 'manifest-attestation', 'manifest-contents']),
        'sbom-digest:not-required', 'sbom-contents:not-required',
        'cloud-hypervisor-digest', 'virtiofsd-digest',
        'cloud-hypervisor-version', 'virtiofsd-version',
        'kernel-digest', common ? 'rootfs-digest:not-required' : 'rootfs-digest', 'supervisor-digest',
        'platform', 'architecture', 'kvm-access', 'kvm-group', 'host-policy',
        'tool-docker', 'docker-infrastructure',
      ]);
      expect(deps.removeArtifactSnapshot).not.toHaveBeenCalled();
    },
  );

  it.each(['common', 'primary'] as const)(
    'does not reach host fallback or version probes after a %s attestation failure',
    async (profile) => {
      const failure = new Error('attestation rejected');
      const deps = dependencies({
        platform: 'darwin',
        verifyManifestAttestation: jest.fn().mockRejectedValue(failure),
      });
      const run = profile === 'common' ? runCloudHypervisorCommonPreflight : runCloudHypervisorPreflight;
      await expect(run(config(), deps)).rejects.toBe(failure);
      expect(deps.readFile).not.toHaveBeenCalled();
      expect(deps.sha256).not.toHaveBeenCalled();
      expect(deps.runVersion).not.toHaveBeenCalled();
      expect(deps.resolveKvmGid).not.toHaveBeenCalled();
      expect(deps.assertHostPolicy).not.toHaveBeenCalled();
      expect(deps.assertDockerInfrastructure).not.toHaveBeenCalled();
      expect(deps.removeArtifactSnapshot).toHaveBeenCalledTimes(1);
      expect(deps.removeArtifactSnapshot).toHaveBeenCalledWith(
        `${CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT}/${profile === 'common' ? 'run-common' : 'run-test'}`,
      );
    },
  );

  it.each(['common', 'primary'] as const)(
    'verifies the final %s artifact digest before classifying host fallback',
    async (profile) => {
      const report = new HostPreflightReporter('bounded-runtime');
      const attempt = jest.spyOn(report, 'attempt');
      const deps = dependencies({
        hostPreflightReporter: report,
        platform: 'darwin',
        sha256: jest.fn(async file => file.endsWith('/awf-supervisor') ? 'f'.repeat(64) : digest),
      });
      const run = profile === 'common' ? runCloudHypervisorCommonPreflight : runCloudHypervisorPreflight;
      await expect(run(config(), deps)).rejects.toThrow(/guest supervisor SHA-256 mismatch/);
      expect(attempt).not.toHaveBeenCalledWith('platform');
      expect(deps.assertHostPolicy).not.toHaveBeenCalled();
      expect(deps.assertDockerInfrastructure).not.toHaveBeenCalled();
      expect(deps.removeArtifactSnapshot).toHaveBeenCalledTimes(1);
    },
  );

  it('retains the resolved physical id path for downstream identity and cleanup tools', async () => {
    const physicalId = '/usr/lib/cargo/bin/coreutils/id';
    const deps = dependencies({
      assertToolAvailable: jest.fn(async (tool: string) =>
        tool === 'id' ? physicalId : `/usr/bin/${tool}`),
    });
    const result = await runCloudHypervisorPreflight(config(), deps);
    expect(result.tools.id).toBe(physicalId);
    expect(result.tools.docker).toBe('/usr/bin/docker');
  });

  it.each(['common', 'primary'] as const)('completes readiness after successful %s preflight', async (profile) => {
    const wrapper = { enclaves: normalizeEnclavesConfig([{ script: {}, repos: [] }]) } as WrapperConfig;
    const publish = (hostPreflight: HostPreflightProgress) =>
      updateEnclaveStartupProgress(wrapper, { hostPreflight });
    const report = new HostPreflightReporter('bounded-runtime', publish);
    const deps = dependencies({ hostPreflightReporter: report });
    if (profile === 'common') {
      await runCloudHypervisorCommonPreflight(config({ rootfsPath: undefined }), deps);
    } else {
      await runCloudHypervisorPreflight(config(), deps);
    }
    for (const id of ['rootfs-trust', 'rootfs-digest']) {
      expect(getEnclaveStartupProgress(wrapper)?.startupChecks?.checks[`bounded-runtime/${id}`])
        .toEqual([profile === 'common' ? 'not-required' : 'passed', 'none']);
    }
    expect(deps.sha256).toHaveBeenCalledTimes(profile === 'common' ? 4 : 5);

    // These gates belong to the bounded-storage wrapper or the mocked host probes.
    for (const id of [
      'configured-role', 'tool-mount', 'tool-umount', 'invocation-root', 'invocation-parent',
      'resource-journal', 'storage-allocation', 'storage-ancestor', 'storage-parent', 'storage-root',
      'storage-tmpfs', 'storage-propagation-set', 'storage-propagation', 'storage-layout',
      'storage-artifact-mount', 'storage-run-mounts', 'invocation-directory', 'invocation-mount',
      'storage-verification', 'snapshot-journal', 'root', 'ipv4-control', 'ipv6-control',
      'seccomp-control', 'cgroup-v2', 'docker-info', 'docker-compose',
    ] as const) {
      report.checkSync(id, () => undefined);
    }
    const startup = new HostPreflightReporter('startup', publish);
    for (const id of Object.keys(schema.scopes.startup) as HostPreflightCheck[]) {
      if (id !== 'readiness') startup.checkSync(id, () => undefined);
    }
    startup.checkSync('readiness', () => assertEnclaveStartupChecklistComplete(wrapper, true));
    expect(() => assertEnclaveStartupChecklistComplete(wrapper)).not.toThrow();
    expect(getEnclaveStartupProgress(wrapper)?.startupChecks?.ready).toBe(true);
  });

  it('attests common artifacts without trusting, staging, or hashing the primary rootfs or SBOM', async () => {
    const checked: string[] = [];
    const deps = dependencies();
    const originalLstat = deps.lstat!;
    deps.lstat = jest.fn(async (file) => {
      checked.push(file);
      if (file.includes('rootfs')) throw new Error('primary rootfs must not be checked');
      return originalLstat(file);
    });
    const result = await runCloudHypervisorCommonPreflight(config({ rootfsPath: undefined }), deps);
    expect(result).not.toHaveProperty('rootfsPath');
    expect(result.artifactDigests).not.toHaveProperty('rootfs');
    expect(deps.createArtifactSnapshot).not.toHaveBeenCalled();
    expect(deps.createCommonArtifactSnapshot).toHaveBeenCalledWith(
      expect.not.objectContaining({ rootfsPath: expect.anything(), rootfsSbomPath: expect.anything() }),
      expect.any(Function),
    );
    expect(checked.some((file) => file.includes('rootfs'))).toBe(false);
    expect(deps.verifyManifestAttestation).toHaveBeenCalledWith(
      '/usr/bin/gh', '/snapshot/manifest.json', '/snapshot/manifest.sigstore.jsonl',
    );
  });

  it('fails closed on a common artifact digest mismatch and removes its snapshot', async () => {
    const deps = dependencies({
      sha256: jest.fn(async (file) => file.includes('vmlinux') ? 'f'.repeat(64) : digest),
    });
    await expect(runCloudHypervisorCommonPreflight(config({ rootfsPath: undefined }), deps))
      .rejects.toThrow(/guest kernel.*SHA-256 mismatch/);
    expect(deps.removeArtifactSnapshot).toHaveBeenCalledWith(
      `${CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT}/run-common`,
    );
  });

  it.each([
    {
      failure: 'attestation',
      override: { verifyManifestAttestation: async () => { throw new Error('attestation rejected'); } },
      message: /attestation rejected/,
    },
    {
      failure: 'version',
      override: { runVersion: async () => 'v52.0' },
      message: /pinned to v53.0/,
    },
    {
      failure: 'host',
      override: { platform: 'darwin' as const },
      message: /requires Linux with KVM/,
    },
  ])('fails closed when common $failure validation fails', async ({ override, message }) => {
    const deps = dependencies(override);
    await expect(runCloudHypervisorCommonPreflight(config({ rootfsPath: undefined }), deps))
      .rejects.toThrow(message);
    expect(deps.removeArtifactSnapshot).toHaveBeenCalledWith(
      `${CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT}/run-common`,
    );
  });

  it('rejects unattested enclave common preflight even when the development bypass is configured', async () => {
    const publish = jest.fn();
    const deps = dependencies({
      hostPreflightReporter: new HostPreflightReporter('bounded-runtime', publish),
    });
    await expect(runCloudHypervisorCommonPreflight(config({
      rootfsPath: undefined, developmentAllowUnattestedArtifacts: true,
    }), deps)).rejects.toThrow(/attested primary manifest/);
    const progress: HostPreflightProgress = publish.mock.lastCall[0];
    expect(progress.checks.filter((check) => check.result === 'failed')).toEqual([
      { id: 'artifact-configuration', result: 'failed', reason: 'unknown' },
    ]);
    expect(deps.createCommonArtifactSnapshot).not.toHaveBeenCalled();
  });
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

  it.each([
    'getent', 'getfacl', 'groupdel', 'id', 'ip', 'nft', 'sysctl', 'flock',
    'mke2fs', 'debugfs', 'e2fsck', 'rsync', 'mount', 'umount', 'setfacl', 'setpriv',
    'useradd', 'userdel', 'gh', 'docker',
  ])('identifies a failure of required trusted tool %s before a gateway can start', async (tool) => {
    const records: HostPreflightProgress[] = [];
    const error = Object.assign(new Error('/private/SECRET\nBearer credential'), { code: 'EACCES' });
    const deps = dependencies({
      hostPreflightReporter: new HostPreflightReporter('bounded-runtime', (record) => records.push(record)),
      assertToolAvailable: jest.fn(async (candidate) => {
        if (candidate === tool) throw error;
        return `/trusted/${candidate}`;
      }),
    });
    await expect(runCloudHypervisorPreflight(config(), deps)).rejects.toThrow(/requires host tool|SECRET/);
    const last = records[records.length - 1];
    expect(last.checks.filter((check) => check.result === 'failed'))
      .toEqual([{ id: `tool-${tool}`, result: 'failed', reason: 'EACCES' }]);
    expect(JSON.stringify(last)).not.toMatch(/private|SECRET|Bearer|credential/);
    expect(last.checks.find((check) => check.id === 'docker-infrastructure')?.result).toBe('not-attempted');
  });

  it.each([
    { check: 'cloud-hypervisor-trust', file: '/opt/cloud-hypervisor' },
    { check: 'virtiofsd-trust', file: '/opt/virtiofsd' },
    { check: 'kernel-trust', file: '/opt/vmlinux.bin' },
    { check: 'rootfs-trust', file: '/opt/rootfs.ext4' },
    { check: 'supervisor-trust', file: '/opt/awf-supervisor' },
    { check: 'manifest-trust', file: '/opt/manifest.json' },
    { check: 'bundle-trust', file: '/opt/manifest.sigstore.jsonl' },
    { check: 'kvm-access', file: '/dev/kvm' },
  ])('records the actual $check access failure and not unexecuted later checks', async ({ check, file }) => {
    const publish = jest.fn();
    await expect(runCloudHypervisorPreflight(config(), dependencies({
      hostPreflightReporter: new HostPreflightReporter('bounded-runtime', publish),
      access: async (candidate) => {
        if (candidate === file) throw Object.assign(new Error('/private/SECRET'), { code: 'EPERM' });
      },
    }))).rejects.toThrow();
    const record = publish.mock.calls[publish.mock.calls.length - 1][0] as HostPreflightProgress;
    expect(record.checks.filter((item) => item.result === 'failed'))
      .toEqual([{ id: check, result: 'failed', reason: 'EPERM' }]);
    expect(record.checks.find((item) => item.id === 'docker-info')?.result).toBe('not-attempted');
    expect(JSON.stringify(record)).not.toContain(file);
  });

  it.each([
    { reason: 'file-symlink', stat: { isSymbolicLink: () => true } },
    { reason: 'file-type', stat: { isFile: () => false } },
    { reason: 'file-owner', stat: { uid: 2000 } },
    { reason: 'file-writable', stat: { mode: 0o100777 } },
  ])('rejects $reason on the snapshot source before allocating or probing any snapshot', async ({ reason, stat }) => {
    const published: HostPreflightProgress[] = [];
    const deps = dependencies({
      hostPreflightReporter: new HostPreflightReporter('bounded-runtime', (value) => published.push(value)),
    });
    const original = deps.lstat!;
    deps.lstat = async (file) => ({
      ...await original(file), ...(file === '/opt/rootfs.ext4' ? stat : {}),
    });
    await expect(runCloudHypervisorPreflight(config(), deps)).rejects.toThrow();
    const record = published[published.length - 1];
    expect(record.checks.filter((check) => check.result === 'failed')).toEqual([
      { id: 'rootfs-trust', result: 'failed', reason },
    ]);
    expect(record.checks.find((check) => check.id === 'artifact-snapshot')?.result).toBe('not-attempted');
    expect(deps.createArtifactSnapshot).not.toHaveBeenCalled();
    expect(deps.verifyManifestAttestation).not.toHaveBeenCalled();
    expect(deps.runVersion).not.toHaveBeenCalled();
    expect(JSON.stringify(published)).not.toContain('/opt/');
  });

  it.each([
    { check: 'artifact-configuration', setup: { kernelPath: undefined }, reason: 'unknown' },
    { check: 'artifact-snapshot', override: { createArtifactSnapshot: async () => { throw Object.assign(new Error('secret'), { code: 'ENOSPC' }); } }, reason: 'ENOSPC' },
    { check: 'manifest-attestation', override: { verifyManifestAttestation: async () => { throw new Error('secret'); } }, reason: 'unknown' },
    { check: 'manifest-contents', override: { readFile: async () => '{"secret":true}' }, reason: 'unknown' },
    { check: 'cloud-hypervisor-digest', override: { sha256: async () => 'f'.repeat(64) }, reason: 'digest-mismatch' },
    { check: 'cloud-hypervisor-version', override: { runVersion: async () => 'secret' }, reason: 'version-format' },
    { check: 'cloud-hypervisor-version', override: { runVersion: async () => 'v52.0' }, reason: 'version-mismatch' },
    { check: 'platform', override: { platform: 'darwin' as const }, reason: 'requirement-not-met' },
    { check: 'architecture', override: { arch: 'arm64' }, reason: 'requirement-not-met' },
    { check: 'kvm-group', override: { resolveKvmGid: async () => { throw Object.assign(new Error('secret'), { code: 'ENOENT' }); } }, reason: 'ENOENT' },
    { check: 'host-policy', override: { assertHostPolicy: async () => { throw new Error('secret'); } }, reason: 'unknown' },
    { check: 'docker-infrastructure', override: { assertDockerInfrastructure: async () => { throw new Error('secret'); } }, reason: 'unknown' },
  ])('preserves the actual $check error while reporting safe reason $reason', async ({ check, override, setup, reason }) => {
    const publish = jest.fn();
    await expect(runCloudHypervisorPreflight(config(setup), dependencies({
      ...override, hostPreflightReporter: new HostPreflightReporter('bounded-runtime', publish),
    }))).rejects.toThrow();
    const record = publish.mock.calls[publish.mock.calls.length - 1][0] as HostPreflightProgress;
    expect(record.checks.filter((item) => item.result === 'failed'))
      .toEqual([{ id: check, result: 'failed', reason }]);
    expect(JSON.stringify(record)).not.toContain('secret');
  });

  it.each([
    ['virtiofsd-digest', '/snapshot/virtiofsd'],
    ['kernel-digest', '/snapshot/vmlinux.bin'],
    ['rootfs-digest', '/snapshot/rootfs.ext4'],
    ['supervisor-digest', '/snapshot/awf-supervisor'],
  ])('retains per-artifact digest attribution for %s', async (check, file) => {
    const publish = jest.fn();
    await expect(runCloudHypervisorPreflight(config(), dependencies({
      hostPreflightReporter: new HostPreflightReporter('bounded-runtime', publish),
      sha256: async (candidate) => candidate === file ? 'f'.repeat(64) : digest,
    }))).rejects.toThrow(/SHA-256 mismatch/);
    const record = publish.mock.calls[publish.mock.calls.length - 1][0] as HostPreflightProgress;
    expect(record.checks.find((item) => item.id === check))
      .toEqual({ id: check, result: 'failed', reason: 'digest-mismatch' });
  });

  it.each([
    ['ipv4-control', '/proc/sys/net/ipv4/ip_forward'],
    ['ipv6-control', '/proc/sys/net/ipv6/conf/all/disable_ipv6'],
    ['seccomp-control', '/proc/sys/kernel/seccomp/actions_avail'],
    ['cgroup-v2', '/sys/fs/cgroup/cgroup.controllers'],
  ] as [HostPreflightCheck, string][])('distinguishes the default host-policy check %s', async (check, file) => {
    jest.spyOn(process, 'getuid').mockReturnValue(0);
    jest.spyOn(fs, 'access').mockImplementation(async (candidate) => {
      if (candidate === file) throw Object.assign(new Error('/private/SECRET'), { code: 'EACCES' });
    });
    const publish = jest.fn();
    await expect(cloudHypervisorPreflightTestHelpers.defaultDependencies.assertHostPolicy(
      new HostPreflightReporter('bounded-runtime', publish),
    )).rejects.toBeInstanceOf(CloudHypervisorUnsupportedHostError);
    const record = publish.mock.calls[publish.mock.calls.length - 1][0] as HostPreflightProgress;
    expect(record.checks.filter((item) => item.result === 'failed'))
      .toEqual([{ id: check, result: 'failed', reason: 'EACCES' }]);
  });

  it.each(['docker-info', 'docker-compose'])('distinguishes the real Docker command gate %s', async (check) => {
    mockedExeca.mockImplementation((async (_binary: string, args: string[]) => ({
      exitCode: args[0] === (check === 'docker-info' ? 'info' : 'compose') ? 1 : 0,
      stdout: '/private/SECRET', stderr: '/private/SECRET',
    })) as typeof execa);
    const publish = jest.fn();
    await expect(cloudHypervisorPreflightTestHelpers.defaultDependencies.assertDockerInfrastructure(
      '/trusted/docker', new HostPreflightReporter('bounded-runtime', publish),
    )).rejects.toThrow(/failed with code 1/);
    const record = publish.mock.calls[publish.mock.calls.length - 1][0] as HostPreflightProgress;
    expect(record.checks.find((item) => item.id === check))
      .toEqual({ id: check, result: 'failed', reason: 'command-failed' });
    expect(JSON.stringify(record)).not.toContain('SECRET');
  });

  it.each(['rootless', 'userns', 'userns,other=enabled'])('rejects Docker security option %s on a self-hosted VM', async (option) => {
    mockedExeca.mockResolvedValueOnce({
      exitCode: 0, stdout: JSON.stringify(['name=seccomp,profile=builtin', `name=${option}`]), stderr: '',
    } as never);
    await expect(cloudHypervisorPreflightTestHelpers.defaultDependencies.assertDockerInfrastructure(
      '/trusted/docker', new HostPreflightReporter('bounded-runtime'), true,
    )).rejects.toThrow(/requires a rootful Docker Engine/);
    expect(mockedExeca).not.toHaveBeenCalledWith('/trusted/docker', ['compose', 'version'], expect.anything());
  });

  it.each([
    ['1000', '1000', true],
    ['999', '1000', false],
    ['1000', '999', false],
    ['1000', '0', false],
    [undefined, undefined, false],
  ])('checks the actual sudo identity before self-hosted preflight: %s:%s', (uid, gid, allowed) => {
    jest.spyOn(process, 'getuid').mockReturnValue(0);
    jest.spyOn(process, 'getgid').mockReturnValue(0);
    const environment = jest.replaceProperty(process, 'env', { ...process.env });
    if (uid === undefined) delete process.env.SUDO_UID; else process.env.SUDO_UID = uid;
    if (gid === undefined) delete process.env.SUDO_GID; else process.env.SUDO_GID = gid;
    try {
      const check = cloudHypervisorPreflightTestHelpers.defaultDependencies.assertSelfHostedOperatorIdentity;
      if (allowed) expect(check).not.toThrow();
      else expect(check).toThrow(/operator UID and GID/);
    } finally {
      environment.restore();
    }
  });

  it('runs default version, tool, and digest host probes', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    mockedExeca
      .mockResolvedValueOnce({
        exitCode: 0,
        stdout: `node ${process.version.slice(1)}`,
        stderr: '',
      } as never)
      .mockResolvedValueOnce({
        exitCode: 1,
        stdout: '',
        stderr: 'unsupported flag',
      } as never);
    await expect(defaults.runVersion(process.execPath)).resolves.toContain(
      process.version.slice(1),
    );
    await expect(defaults.runVersion('/bin/false')).rejects.toThrow(
      /--version" exited with code/,
    );

    const mountPath = process.platform === 'darwin' ? '/sbin/mount' : '/usr/bin/mount';
    const mountDirectory = path.dirname(mountPath);
    const mountPaths = [mountPath];
    for (let ancestor = mountDirectory; ancestor !== path.parse(ancestor).root; ancestor = path.dirname(ancestor)) {
      mountPaths.push(ancestor);
    }
    jest.spyOn(fs, 'lstat').mockImplementation(async (filePath) => {
      if (!['/trusted', '/trusted/bin', '/trusted/bin/false', ...mountPaths].includes(String(filePath))) {
        throw Object.assign(new Error('missing tool'), { code: 'ENOENT' });
      }
      return {
        isFile: () => true,
        isSymbolicLink: () => false,
        mode: 0o100755,
        size: 1,
        uid: 0,
      } as Awaited<ReturnType<typeof fs.lstat>>;
    });
    jest.spyOn(fs, 'access').mockResolvedValue(undefined);
    process.env.PATH = `${path.delimiter}/trusted/bin${path.delimiter}${mountDirectory}`;
    await expect(defaults.assertToolAvailable('false'))
      .resolves.toBe('/trusted/bin/false');
    await expect(defaults.assertToolAvailable('mount'))
      .resolves.toBe(mountPath);
    await expect(defaults.assertToolAvailable('definitely-not-an-awf-tool'))
      .rejects.toThrow(/was not found on PATH/);

    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'awf-ch-preflight-digest-'));
    const target = path.join(directory, 'artifact');
    try {
      await fs.writeFile(target, 'verified artifact');
      await expect(calculateSha256(target)).resolves.toBe(
        createHash('sha256').update('verified artifact').digest('hex'),
      );
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it('reports actionable version probe failures for signals and spawn errors', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    mockedExeca
      .mockResolvedValueOnce({
        exitCode: null,
        signal: 'SIGKILL',
        stdout: '',
        stderr: 'killed by host',
      } as never)
      .mockResolvedValueOnce({
        exitCode: undefined,
        signal: undefined,
        code: 'EACCES',
        shortMessage: 'Command failed with EACCES: spawn EACCES',
        stdout: '',
        stderr: '',
      } as never);

    await expect(defaults.runVersion('/snapshot/cloud-hypervisor')).rejects.toThrow(
      /terminated by signal SIGKILL \(exitCode=null, signalCode=SIGKILL\): killed by host/,
    );
    await expect(defaults.runVersion('/snapshot/cloud-hypervisor')).rejects.toThrow(
      /Permission denied executing "\/snapshot\/cloud-hypervisor --version".*exec-capable mount: code=EACCES; Command failed with EACCES: spawn EACCES/,
    );
    mockedExeca.mockResolvedValueOnce({
      exitCode: undefined,
      signal: undefined,
      code: 'EACCES',
      shortMessage: 'Command failed with EACCES: spawn EACCES',
      stdout: '',
      stderr: '',
    } as never);
    await expect(defaults.runVersion('/snapshot/cloud-hypervisor')).rejects.toMatchObject({
      code: 'EACCES',
    });
  });

  it('includes identity, mount, stat, and ACL diagnostics for EACCES version probes', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    (mockedExeca as unknown as jest.Mock).mockImplementation(async (
      command: string,
      args?: string[],
    ) => {
      if (command === '/snapshot/cloud-hypervisor') {
        return {
          exitCode: undefined,
          signal: undefined,
          code: 'EACCES',
          shortMessage: 'Command failed with EACCES: spawn EACCES',
          stdout: '',
          stderr: '',
        } as never;
      }
      if (command === '/usr/bin/getfacl') {
        return {
          exitCode: 0,
          stdout: `user::rwx\nuser:${args?.[3] ?? 'unknown'}:r-x`,
          stderr: '',
        } as never;
      }
      throw new Error(`unexpected command: ${String(command)}`);
    });
    jest.spyOn(fs, 'access').mockResolvedValue(undefined);
    jest.spyOn(fs, 'readFile').mockImplementation(async (filePath) => {
      if (filePath === '/proc/self/mountinfo') {
        return '25 1 0:24 / / rw,relatime - ext4 /dev/root rw\n' +
          '26 25 0:25 / /snapshot rw,nosuid,nodev,noexec - tmpfs tmpfs rw\n';
      }
      return manifest();
    });
    jest.spyOn(fs, 'lstat').mockResolvedValue({
      isSymbolicLink: () => false,
      isDirectory: () => false,
      isFile: () => true,
      mode: 0o100555,
      uid: 0,
      gid: 0,
      size: 1,
    } as never);

    await expect(defaults.runVersion('/snapshot/cloud-hypervisor')).rejects.toThrow(
      /Cloud Hypervisor execution diagnostics:[\s\S]*identity: uid=[\s\S]*mount: \/snapshot type=tmpfs source=tmpfs options=rw,nosuid,nodev,noexec[\s\S]*\/snapshot\/cloud-hypervisor: stat=file,mode=0555,uid=0,gid=0,size=1; acl=/,
    );
  });

  it('reports a missing external binary without describing it as a permission failure', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    mockedExeca.mockRejectedValueOnce(
      Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
    );

    const error = await defaults.runVersion('/snapshot/cloud-hypervisor').catch((caught) => caught);
    expect(error).toMatchObject({ code: 'ENOENT' });
    expect((error as Error).message).toMatch(
      /Required external binary "\/snapshot\/cloud-hypervisor" is unavailable.*code=ENOENT/,
    );
    expect((error as Error).message).not.toMatch(/permission|executable|exec-capable/i);
  });

  it('runs host policy and Docker probes through the default helper', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    jest.spyOn(process, 'getuid').mockReturnValue(0);
    const access = jest.spyOn(fs, 'access').mockResolvedValue(undefined);
    await expect(defaults.assertHostPolicy()).resolves.toBe(2);
    expect(access).toHaveBeenCalledWith(
      '/proc/sys/kernel/seccomp/actions_avail',
      constants.R_OK,
    );

    mockedExeca.mockResolvedValue({
      exitCode: 0,
      stdout: 'available',
      stderr: '',
    } as never);
    await expect(defaults.assertDockerInfrastructure('/usr/bin/docker')).resolves.toBeUndefined();
    expect(mockedExeca).toHaveBeenCalledWith(
      '/usr/bin/docker',
      ['compose', 'version'],
      expect.objectContaining({ timeout: 10_000, reject: false }),
    );

    const statSpy = jest.spyOn(fs, 'stat').mockResolvedValue({ gid: 978 } as never);
    await expect(defaults.resolveKvmGid()).resolves.toBe(978);
    expect(statSpy).toHaveBeenCalledWith('/dev/kvm');
  });

  it('verifies the manifest with the offline bundle and exact release workflow identity', async () => {
    mockedExeca.mockResolvedValue({
      exitCode: 0,
      stdout: 'Loaded digest sha256:abc',
      stderr: '',
    } as never);
    await expect(
      cloudHypervisorPreflightTestHelpers.defaultDependencies.verifyManifestAttestation(
        '/usr/bin/gh',
        '/opt/manifest.json',
        '/opt/manifest.sigstore.jsonl',
      ),
    ).resolves.toBeUndefined();
    expect(mockedExeca).toHaveBeenCalledWith(
      '/usr/bin/gh',
      [
        'attestation',
        'verify',
        '/opt/manifest.json',
        '--repo',
        'github/gh-aw-firewall',
        '--bundle',
        '/opt/manifest.sigstore.jsonl',
        '--signer-workflow',
        'github/gh-aw-firewall/.github/workflows/release.yml',
        '--deny-self-hosted-runners',
      ],
      expect.objectContaining({ reject: false, timeout: 30_000 }),
    );
  });

  it('reports host policy and Docker probe failures', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    jest.spyOn(process, 'getuid').mockReturnValue(1000);
    await expect(defaults.assertHostPolicy()).rejects.toThrow(/requires root/);

    mockedExeca.mockResolvedValue({
      exitCode: 1,
      stdout: '',
      stderr: 'daemon unavailable',
    } as never);
    await expect(defaults.assertDockerInfrastructure('/usr/bin/docker'))
      .rejects.toThrow(/\/usr\/bin\/docker info failed.*daemon unavailable/);
  });

  it('rejects cgroup v1-only hosts explicitly instead of falling back', async () => {
    const defaults = cloudHypervisorPreflightTestHelpers.defaultDependencies;
    jest.spyOn(process, 'getuid').mockReturnValue(0);
    jest.spyOn(fs, 'access').mockImplementation(async (target) => {
      if (target === '/sys/fs/cgroup/cgroup.controllers') {
        throw new Error('no cgroup v2');
      }
      return undefined;
    });
    await expect(defaults.assertHostPolicy())
      .rejects.toThrow(/requires the cgroup v2 unified hierarchy.*no cgroup v2/);
  });

  it('parses Cloud Hypervisor release output', () => {
    expect(parseCloudHypervisorVersion('cloud-hypervisor v53.0')).toBe('53.0');
    expect(parseCloudHypervisorVersion('53.0')).toBe('53.0');
    expect(() => parseCloudHypervisorVersion('unknown')).toThrow(/Could not parse/);
  });

  it('parses and pins virtiofsd v1.13.3 output', () => {
    expect(VIRTIOFSD_RELEASE_VERSION).toBe('1.13.3');
    expect(parseVirtiofsdVersion('virtiofsd 1.13.3')).toBe('1.13.3');
    expect(parseVirtiofsdVersion('virtiofsd backend 1.10.0')).toBe('1.10.0');
    expect(() => parseVirtiofsdVersion('virtiofsd unknown')).toThrow(/Could not parse/);
  });

  it('verifies the attested manifest before its five artifact digests', async () => {
    const deps = dependencies();
    const result = await runCloudHypervisorPreflight(config({
    }), deps);

    expect(result.version).toBe('53.0');
    expect(result.cloudHypervisorBinary).toBe('/snapshot/cloud-hypervisor');
    expect(result.virtiofsdBinary).toBe('/snapshot/virtiofsd');
    expect(result.kernelPath).toBe('/snapshot/vmlinux.bin');
    expect(result.rootfsPath).toBe('/snapshot/rootfs.ext4');
    expect(result.supervisorPath).toBe('/snapshot/awf-supervisor');
    expect(result.artifactSnapshotDirectory).toContain('run-test');
    expect(result.cgroupVersion).toBe(2);
    expect(result.kvmGid).toBe(978);
    expect(deps.resolveKvmGid).toHaveBeenCalledTimes(1);
    expect(deps.access).toHaveBeenCalledWith(
      '/dev/kvm',
      constants.R_OK | constants.W_OK,
    );
    expect(deps.sha256).toHaveBeenCalledTimes(5);
    expect(deps.assertToolAvailable).toHaveBeenCalledTimes(20);
    expect(deps.assertDockerInfrastructure).toHaveBeenCalledWith('/usr/bin/docker', expect.anything(), false);
    expect(deps.verifyManifestAttestation).toHaveBeenCalledWith(
      '/usr/bin/gh',
      '/snapshot/manifest.json',
      '/snapshot/manifest.sigstore.jsonl',
    );
    const sparseCopy = (deps.createArtifactSnapshot as jest.Mock).mock.calls[0][1];
    await sparseCopy('/source/rootfs.ext4', '/snapshot/rootfs.ext4');
    expect(deps.copySparseFile).toHaveBeenCalledWith(
      '/usr/bin/rsync',
      '/source/rootfs.ext4',
      '/snapshot/rootfs.ext4',
    );
    expect(result.tools).toEqual({
      getfacl: '/usr/bin/getfacl',
      getent: '/usr/bin/getent',
      groupdel: '/usr/bin/groupdel',
      id: '/usr/bin/id',
      ip: '/usr/bin/ip',
      docker: '/usr/bin/docker',
      nft: '/usr/bin/nft',
      sysctl: '/usr/bin/sysctl',
      flock: '/usr/bin/flock',
      mke2fs: '/usr/bin/mke2fs',
      debugfs: '/usr/bin/debugfs',
      e2fsck: '/usr/bin/e2fsck',
      rsync: '/usr/bin/rsync',
      mount: '/usr/bin/mount',
      umount: '/usr/bin/umount',
      setpriv: '/usr/bin/setpriv',
      setfacl: '/usr/bin/setfacl',
      useradd: '/usr/bin/useradd',
      userdel: '/usr/bin/userdel',
    });
  });

  it('validates artifacts before rejecting inaccessible KVM', async () => {
    const access = jest.fn(async (filePath: string) => {
      if (filePath === '/dev/kvm') throw new Error('EACCES');
    });
    const lstat = jest.fn().mockResolvedValue({
      isFile: () => true,
      isSymbolicLink: () => false,
      mode: 0o100755,
      size: 1,
      uid: 0,
    });
    const sha256 = jest.fn().mockResolvedValue(digest);
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ access, lstat, sha256 }),
    )).rejects.toThrow(/readable and writable \/dev\/kvm.*EACCES/);
    expect(lstat).toHaveBeenCalled();
    expect(sha256).toHaveBeenCalledWith('/snapshot/cloud-hypervisor');
  });

  it('retries a transient version-probe failure after digests already verified', async () => {
    const runVersion = jest.fn()
      .mockRejectedValueOnce(new Error('"cloud-hypervisor --version" exited with code undefined'))
      .mockResolvedValueOnce('cloud-hypervisor v53.0')
      .mockResolvedValueOnce('virtiofsd 1.13.3');
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ runVersion }),
    )).resolves.toBeDefined();
    expect(runVersion).toHaveBeenCalledTimes(3);
  });

  it('fails closed after exhausting version-probe retries', async () => {
    const runVersion = jest.fn().mockRejectedValue(
      new Error('"cloud-hypervisor --version" exited with code undefined'),
    );
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ runVersion }),
    )).rejects.toThrow(/exited with code undefined/);
    expect(runVersion).toHaveBeenCalledTimes(3);
  });

  it('does not retry deterministic version-probe failures like EACCES/ENOENT', async () => {
    const runVersion = jest.fn().mockRejectedValue(
      new Error(
        'Unable to execute "/snapshot/cloud-hypervisor --version"; verify the trusted Cloud ' +
        'Hypervisor artifact exists, is executable, and is complete: code=EACCES; spawn EACCES',
      ),
    );
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ runVersion }),
    )).rejects.toThrow(/code=EACCES/);
    expect(runVersion).toHaveBeenCalledTimes(1);
  });

  it('does not retry a structured error.code marking a deterministic failure', async () => {
    const runVersion = jest.fn().mockRejectedValue(
      Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
    );
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ runVersion }),
    )).rejects.toThrow(/spawn ENOENT/);
    expect(runVersion).toHaveBeenCalledTimes(1);
  });

  it('rejects mismatched versions, unsafe permissions, and digest mismatches', async () => {
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ runVersion: jest.fn().mockResolvedValue('cloud-hypervisor v52.0') }),
    )).rejects.toThrow(/pinned to v53\.0/);

    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({
        lstat: jest.fn().mockResolvedValue({
          isFile: () => true,
          isSymbolicLink: () => false,
          mode: 0o100777,
          size: 1,
          uid: 1000,
        }),
      }),
    )).rejects.toThrow(/must not be group- or world-writable/);

    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ sha256: jest.fn().mockResolvedValue('b'.repeat(64)) }),
    )).rejects.toThrow(/SHA-256 mismatch/);

    process.env.AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS = '1';
    await expect(runCloudHypervisorPreflight(
      config({
        developmentAllowUnattestedArtifacts: true,
        sha256: {
          cloudHypervisor: digest,
          virtiofsd: digest,
          kernel: 'bad',
          rootfs: digest,
          supervisor: digest,
        },
      }),
      dependencies(),
    )).rejects.toThrow(/must contain exactly 64 hexadecimal/);
  });

  it('fails closed when attestation verification fails before reading the manifest', async () => {
    const readFile = jest.fn();
    const removeArtifactSnapshot = jest.fn().mockResolvedValue(undefined);
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({
        readFile,
        removeArtifactSnapshot,
        verifyManifestAttestation: jest.fn().mockRejectedValue(new Error('bad signature')),
      }),
    )).rejects.toThrow(/bad signature/);
    expect(readFile).not.toHaveBeenCalled();
    expect(removeArtifactSnapshot).toHaveBeenCalledWith(
      `${CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT}/run-test`,
    );
  });

  describe('primary rootfs inventory', () => {
    function inventoryDependencies(
      overrides: Partial<CloudHypervisorPreflightDependencies> = {},
      rootfsDigest = digest,
    ): Partial<CloudHypervisorPreflightDependencies> {
      const input = JSON.parse(manifest());
      input.artifacts.rootfs.sbom = { file: 'rootfs.sbom.spdx.json', sha256: digest };
      const inventory = JSON.stringify({
        spdxVersion: 'SPDX-2.3',
        packages: [{
          SPDXID: 'SPDXRef-Rootfs',
          checksums: [{ algorithm: 'SHA256', checksumValue: rootfsDigest }],
        }],
        files: [{ fileName: '/bin/bash' }],
      });
      return dependencies({
        readFile: jest.fn(async file => file.endsWith('.spdx.json') ? inventory : JSON.stringify(input)),
        ...overrides,
      });
    }

    it('stages and verifies the inventory from the immutable snapshot on every use', async () => {
      const deps = inventoryDependencies();
      await runCloudHypervisorPreflight(config(), deps);
      await runCloudHypervisorPreflight(config(), deps);
      expect(deps.createArtifactSnapshot).toHaveBeenCalledWith(
        expect.objectContaining({ rootfsSbomPath: '/opt/rootfs.sbom.spdx.json' }), expect.any(Function),
      );
      expect((deps.sha256 as jest.Mock).mock.calls.filter(([file]) =>
        file === '/snapshot/rootfs.sbom.spdx.json')).toHaveLength(2);
      expect(deps.readFile).toHaveBeenCalledWith('/snapshot/rootfs.sbom.spdx.json');
    });

    it.each(['initial use', 'cache reuse'])('rejects a missing inventory on %s', async phase => {
      const deps = inventoryDependencies();
      if (phase === 'cache reuse') await runCloudHypervisorPreflight(config(), deps);
      (deps.access as jest.Mock).mockImplementation(async file => {
        if (file === '/opt/rootfs.sbom.spdx.json') throw new Error('missing inventory');
      });
      await expect(runCloudHypervisorPreflight(config(), deps)).rejects.toThrow('missing inventory');
    });

    it.each(['initial use', 'cache reuse'])('rejects a tampered inventory on %s', async phase => {
      const deps = inventoryDependencies();
      if (phase === 'cache reuse') await runCloudHypervisorPreflight(config(), deps);
      (deps.sha256 as jest.Mock).mockImplementation(async file =>
        file.endsWith('.spdx.json') ? 'f'.repeat(64) : digest);
      await expect(runCloudHypervisorPreflight(config(), deps)).rejects.toThrow(/SBOM.*SHA-256 mismatch/);
      expect(deps.removeArtifactSnapshot).toHaveBeenCalled();
    });

    it('rejects an inventory that does not bind the final rootfs digest', async () => {
      await expect(runCloudHypervisorPreflight(config(), inventoryDependencies({}, 'f'.repeat(64))))
        .rejects.toThrow(/SBOM does not bind its final filesystem digest/);
    });

    it('rejects a declared inventory missing before snapshot creation', async () => {
      const deps = inventoryDependencies();
      const lstat = deps.lstat!;
      deps.lstat = async file => {
        if (file.endsWith('.spdx.json')) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
        return lstat(file);
      };
      await expect(runCloudHypervisorPreflight(config(), deps)).rejects.toThrow(/SBOM snapshot is missing/);
      expect(deps.verifyManifestAttestation).toHaveBeenCalled();
      expect(deps.removeArtifactSnapshot).toHaveBeenCalled();
    });
  });

  it('requires conspicuous dual opt-in for development-only legacy digests', async () => {
    const legacy = config({
      artifactManifestPath: undefined,
      artifactManifestBundlePath: undefined,
      artifactReleaseTag: undefined,
      developmentAllowUnattestedArtifacts: true,
      sha256: {
        cloudHypervisor: digest,
        virtiofsd: digest,
        kernel: digest,
        rootfs: digest,
        supervisor: digest,
      },
    });
    await expect(runCloudHypervisorPreflight(legacy, dependencies()))
      .rejects.toThrow(/AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS=1/);

    process.env.AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS = '1';
    const deps = dependencies();
    await expect(runCloudHypervisorPreflight(legacy, deps)).resolves.toBeDefined();
    expect(deps.verifyManifestAttestation).not.toHaveBeenCalled();
  });

  it('rejects a missing or mismatched sibling virtiofsd', async () => {
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({
        lstat: jest.fn(async (filePath: string) => {
          if (filePath === '/opt/virtiofsd') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
          return {
            isFile: () => true,
            isSymbolicLink: () => false,
            mode: 0o100755,
            size: 1,
            uid: 0,
          };
        }),
      }),
    )).rejects.toThrow(/virtiofsd/);

    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({
        runVersion: jest.fn(async (filePath: string) => (
          filePath.endsWith('/virtiofsd') ? 'virtiofsd backend 1.10.0' : 'cloud-hypervisor v53.0'
        )),
      }),
    )).rejects.toThrow(/virtiofsd is pinned to v1\.13\.3; found v1\.10\.0/);
  });

  it('verifies Cloud Hypervisor digest before invoking the binary', async () => {
    const runVersion = jest.fn().mockResolvedValue('cloud-hypervisor v53.0');
    await expect(runCloudHypervisorPreflight(
      config({ sha256: { cloudHypervisor: digest } }),
      dependencies({
        runVersion,
        sha256: jest.fn(async (filePath: string) => (
          filePath === '/snapshot/cloud-hypervisor' ? 'b'.repeat(64) : digest
        )),
      }),
    )).rejects.toThrow(/Cloud Hypervisor binary SHA-256 mismatch/);
    expect(runVersion).not.toHaveBeenCalled();
  });

  it('rejects empty staged artifacts before invoking the binary', async () => {
    const runVersion = jest.fn().mockResolvedValue('cloud-hypervisor v53.0');
    const sha256 = jest.fn().mockResolvedValue(digest);
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({
        runVersion,
        sha256,
        lstat: jest.fn(async (filePath: string) => ({
          isFile: () => true,
          isSymbolicLink: () => false,
          mode: 0o100755,
          size: filePath === '/snapshot/cloud-hypervisor' ? 0 : 1,
          uid: 0,
        })),
      }),
    )).rejects.toThrow(
      /Cloud Hypervisor binary trusted artifact is empty or incomplete before execution/,
    );
    expect(runVersion).not.toHaveBeenCalled();
    expect(sha256).not.toHaveBeenCalledWith('/snapshot/cloud-hypervisor');
  });

  it('rejects missing artifacts, unsupported hosts, and unavailable tools', async () => {
    await expect(runCloudHypervisorPreflight(
      config({ supervisorPath: undefined }),
      dependencies(),
    )).rejects.toThrow(/requires guest kernel, rootfs, and supervisor/);
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ platform: 'darwin' }),
    )).rejects.toThrow(/requires Linux with KVM/);
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ arch: 'arm64' }),
    )).rejects.toThrow(/requires x86_64 runners/);
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({
        assertToolAvailable: jest.fn(async (tool: string) => {
          if (tool === 'ip') throw new Error('missing');
          return `/usr/bin/${tool}`;
        }),
      }),
    )).rejects.toThrow(/requires host tool "ip": missing/);
  });

  it('validates artifact trust before classifying an unsupported host for fallback', async () => {
    const removeArtifactSnapshot = jest.fn().mockResolvedValue(undefined);
    const sha256 = jest.fn(async (filePath: string) => (
      filePath === '/snapshot/cloud-hypervisor' ? 'b'.repeat(64) : digest
    ));
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ platform: 'darwin', sha256, removeArtifactSnapshot }),
    )).rejects.toThrow(/Cloud Hypervisor binary SHA-256 mismatch/);
    expect(sha256).toHaveBeenCalledWith('/snapshot/cloud-hypervisor');
    expect(removeArtifactSnapshot).toHaveBeenCalledWith(
      `${CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT}/run-test`,
    );
  });

  it('classifies only host policy failures as unsupported-host errors', async () => {
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ assertHostPolicy: jest.fn().mockRejectedValue(new Error('missing seccomp')) }),
    )).rejects.toThrow(/host policy is unsupported: missing seccomp/);

    const unsupported = new CloudHypervisorUnsupportedHostError('cgroup policy unsupported');
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ assertHostPolicy: jest.fn().mockRejectedValue(unsupported) }),
    )).rejects.toBe(unsupported);
  });

  it('keeps missing Docker infrastructure fatal after artifact validation', async () => {
    const assertToolAvailable = jest.fn(async (tool: string) => {
      if (tool === 'docker') throw new Error('not installed');
      return `/usr/bin/${tool}`;
    });
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ assertToolAvailable }),
    )).rejects.toThrow(/requires host tool "docker": not installed/);
  });

  it('rejects untrusted artifact files and inaccessible paths', async () => {
    await expect(runCloudHypervisorPreflight(
      config({ cloudHypervisorBinary: 'relative/cloud-hypervisor' }),
      dependencies(),
    )).rejects.toThrow(/path must be absolute/);
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({
        lstat: jest.fn(async (filePath: string) => (
          filePath === '/opt/cloud-hypervisor'
            ? {
                isFile: () => false,
                isSymbolicLink: () => true,
                mode: 0o120777,
                size: 1,
                uid: 0,
              }
            : {
                isFile: () => false,
                isSymbolicLink: () => false,
                mode: 0o040755,
                size: 1,
                uid: 0,
              }
        )),
      }),
    )).rejects.toThrow(/regular file and not a symbolic link/);
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({
        lstat: jest.fn().mockResolvedValue({
          isFile: () => true,
          isSymbolicLink: () => false,
          mode: 0o100755,
          size: 1,
          uid: 4000,
        }),
      }),
    )).rejects.toThrow(/must be owned by root or uid/);
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({
        access: jest.fn(async (filePath: string) => {
          if (filePath !== '/dev/kvm') throw new Error('EACCES');
        }),
      }),
    )).rejects.toThrow(/does not have the required host access/);
  });

  it('uses SUDO_UID as trusted owner when running under sudo', async () => {
    process.env.SUDO_UID = '2001';
    const lstat = jest.fn().mockResolvedValue({
      isFile: () => true,
      isSymbolicLink: () => false,
      mode: 0o100755,
      size: 1,
      uid: 2001,
    });
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ uid: undefined, lstat }),
    )).resolves.toMatchObject({ version: '53.0' });
  });

  it('rejects writable or symlinked parent directories', async () => {
    const lstat = jest.fn(async (filePath: string) => {
      if (filePath === '/opt') {
        return {
          isFile: () => false,
          isSymbolicLink: () => false,
          mode: 0o040777,
          size: 1,
          uid: 0,
        };
      }
      return {
        isFile: () => true,
        isSymbolicLink: () => false,
        mode: 0o100755,
        size: 1,
        uid: 0,
      };
    });
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ lstat }),
    )).rejects.toThrow(/parent directory must not be group- or world-writable/);

    const symlinkParent = jest.fn(async (filePath: string) => {
      if (filePath === '/opt') {
        return {
          isFile: () => false,
          isSymbolicLink: () => true,
          mode: 0o040755,
          size: 1,
          uid: 0,
        };
      }
      return {
        isFile: () => true,
        isSymbolicLink: () => false,
        mode: 0o100755,
        size: 1,
        uid: 0,
      };
    });
    await expect(runCloudHypervisorPreflight(
      config(),
      dependencies({ lstat: symlinkParent }),
    )).rejects.toThrow(/parent directory must not be a symbolic link/);
  });

  it('rejects user-controlled PATH tools', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'awf-ch-preflight-tool-'));
    const tool = path.join(directory, 'ip');
    await fs.writeFile(tool, '#!/bin/sh\n');
    await fs.chmod(tool, 0o755);
    process.env.PATH = directory;
    try {
      await expect(cloudHypervisorPreflightTestHelpers.defaultDependencies.assertToolAvailable('ip'))
        .rejects.toThrow(/trusted host tool "ip"/);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});
