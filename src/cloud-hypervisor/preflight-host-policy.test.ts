import { constants, promises as fs } from 'fs';
import type execa from 'execa';
import type { WrapperConfig } from '../types';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import {
  assertEnclaveStartupChecklistComplete, getEnclaveStartupProgress, updateEnclaveStartupProgress,
} from '../enclave/startup-progress';
import { CloudHypervisorUnsupportedHostError } from './errors';
import { CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT } from './manager-types';
import {
  HostPreflightReporter, type HostPreflightProgress, type HostPreflightCheck,
} from './host-preflight-progress';
import { schema } from './host-preflight-schema';
import {
  cloudHypervisorPreflightTestHelpers, runCloudHypervisorCommonPreflight, runCloudHypervisorPreflight,
} from './preflight';
import { config, dependencies, digest, mockedExeca, usePreflightTestSetup } from './preflight.test-utils';

jest.mock('execa');

describe('Cloud Hypervisor preflight host policy', () => {
  usePreflightTestSetup();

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
});
