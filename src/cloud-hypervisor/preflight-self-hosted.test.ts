import { HostPreflightReporter } from './host-preflight-progress';
import {
  cloudHypervisorPreflightTestHelpers, runCloudHypervisorPreflight, type CloudHypervisorPreflightDependencies,
} from './preflight';
import {
  config, dependencies, digest, manifest, mockedExeca, selfHostedDependencies, usePreflightTestSetup,
} from './preflight.test-utils';

jest.mock('execa');

describe('Cloud Hypervisor preflight self-hosted profile and rootfs inventory', () => {
  usePreflightTestSetup();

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
});
