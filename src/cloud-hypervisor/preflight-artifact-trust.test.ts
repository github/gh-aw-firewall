import { constants, promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT } from './manager-types';
import { HostPreflightReporter, type HostPreflightProgress } from './host-preflight-progress';
import {
  cloudHypervisorPreflightTestHelpers, runCloudHypervisorCommonPreflight, runCloudHypervisorPreflight,
} from './preflight';
import { config, dependencies, digest, manifest, mockedExeca, usePreflightTestSetup } from './preflight.test-utils';

jest.mock('execa');

describe('Cloud Hypervisor preflight artifact trust', () => {
  usePreflightTestSetup();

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
