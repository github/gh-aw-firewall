import {
  NVX_ARTIFACT_RELEASE_TAG,
  NVX_ARTIFACT_SIGNER_WORKFLOW,
  NVX_AGENT_REGRESSION_SIGNER_WORKFLOW,
  NVX_BUILD_TEST_SIGNER_WORKFLOW,
  NVX_SMOKE_SIGNER_WORKFLOW,
  NVX_VALIDATION_SIGNER_WORKFLOW,
} from './artifact-manifest';
import {
  resolveTrustedNvxHostTool,
  runNvxPreflight,
  type NvxArtifactSnapshot,
  type NvxPreflightDependencies,
} from './preflight';
import { buildNvxArtifactManifest } from './test-fixtures.test-utils';

const DIGESTS = {
  nvx: '1'.repeat(64),
  openvmm: '2'.repeat(64),
  kernel: '3'.repeat(64),
  initramfs: '4'.repeat(64),
};

function manifest() {
  return JSON.stringify(buildNvxArtifactManifest(DIGESTS));
}

const options = {
  runId: 'a'.repeat(32),
  expectedReleaseTag: NVX_ARTIFACT_RELEASE_TAG,
  manifestPath: '/trusted/manifest.json',
  artifactManifestBundlePath: '/trusted/manifest.sigstore.json',
  artifacts: {
    nvx: '/trusted/nvx',
    openvmm: '/trusted/openvmm',
    kernel: '/trusted/vmlinux',
    initramfs: '/trusted/initramfs.cpio.gz',
  },
};

function snapshot(): NvxArtifactSnapshot {
  return {
    directory: `/var/lib/awf-nvx/trusted-artifacts/run-${options.runId}`,
    nvx: `/var/lib/awf-nvx/trusted-artifacts/run-${options.runId}/nvx`,
    openvmm: `/var/lib/awf-nvx/trusted-artifacts/run-${options.runId}/openvmm`,
    kernel: `/var/lib/awf-nvx/trusted-artifacts/run-${options.runId}/vmlinux`,
    initramfs: `/var/lib/awf-nvx/trusted-artifacts/run-${options.runId}/initramfs.cpio.gz`,
    manifestPath: `/var/lib/awf-nvx/trusted-artifacts/run-${options.runId}/manifest.json`,
    bundlePath:
      `/var/lib/awf-nvx/trusted-artifacts/run-${options.runId}/manifest.sigstore.json`,
  };
}

function signedManifestReader(signer: string): NvxPreflightDependencies['readFile'] {
  const signedManifest = manifest().replace(NVX_ARTIFACT_SIGNER_WORKFLOW, signer);
  return jest.fn(async (filePath: string) => {
    if (filePath === '/sys/fs/cgroup/cgroup.controllers') return 'cpu memory pids';
    if (filePath === '/proc/sys/kernel/seccomp/actions_avail') {
      return 'kill_process kill_thread errno';
    }
    if (filePath === options.manifestPath || filePath === snapshot().manifestPath) {
      return signedManifest;
    }
    throw new Error(`unexpected read: ${filePath}`);
  });
}

function dependencies(overrides: Partial<NvxPreflightDependencies> = {}):
NvxPreflightDependencies {
  return {
    platform: 'linux',
    arch: 'x64',
    effectiveUid: 0,
    access: jest.fn().mockResolvedValue(undefined),
    readFile: jest.fn(async (filePath) => {
      if (filePath === '/sys/fs/cgroup/cgroup.controllers') return 'cpu memory pids';
      if (filePath === '/proc/sys/kernel/seccomp/actions_avail') {
        return 'kill_process kill_thread errno';
      }
      if (filePath === options.manifestPath) return manifest();
      if (filePath === snapshot().manifestPath) return manifest();
      throw new Error(`unexpected read: ${filePath}`);
    }),
    lstat: jest.fn(async (filePath) => ({
      isFile: () => true,
      isSymbolicLink: () => false,
      uid: 0,
      mode: filePath.endsWith('/nvx') || filePath.endsWith('/openvmm')
        ? 0o100500
        : 0o100400,
      size: 100,
    })),
    sha256: jest.fn(async (filePath) => {
      if (filePath.endsWith('/nvx')) return DIGESTS.nvx;
      if (filePath.endsWith('openvmm')) return DIGESTS.openvmm;
      if (filePath.endsWith('vmlinux')) return DIGESTS.kernel;
      if (filePath.endsWith('initramfs.cpio.gz')) return DIGESTS.initramfs;
      throw new Error(`unexpected digest: ${filePath}`);
    }),
    resolveTool: jest.fn(async (name) => `/usr/bin/${name}`),
    verifyAttestation: jest.fn().mockResolvedValue(undefined),
    createSnapshot: jest.fn().mockResolvedValue(snapshot()),
    removeSnapshot: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('NVX preflight', () => {
  it('requires host controls, verifies attestation and digests, then re-verifies a snapshot', async () => {
    const deps = dependencies();
    const result = await runNvxPreflight(options, deps);

    expect(result.snapshot).toEqual(snapshot());
    expect(deps.access).toHaveBeenCalledWith('/dev/kvm', expect.any(Number));
    expect(deps.access).not.toHaveBeenCalledWith('/dev/net/tun', expect.any(Number));
    expect(deps.verifyAttestation).toHaveBeenCalledWith(
      '/usr/bin/gh',
      snapshot().manifestPath,
      snapshot().bundlePath,
      NVX_ARTIFACT_SIGNER_WORKFLOW,
    );
    expect(deps.createSnapshot).toHaveBeenCalledWith(
      options,
      expect.objectContaining({
        runId: options.runId,
        artifactSnapshotDirectory: snapshot().directory,
      }),
    );
    expect(deps.sha256).toHaveBeenCalledTimes(4);
    expect(deps.sha256).toHaveBeenCalledWith(snapshot().nvx);
  });

  describe('trusted NVX host tool resolution', () => {
    it('accepts a root-owned alternatives symlink whose canonical target stays trusted', async () => {
      const lstat = jest.fn(async (filePath: string) => ({
        isFile: () => filePath === '/usr/sbin/xtables-nft-multi',
        isSymbolicLink: () => false,
        uid: 0,
        mode: 0o100755,
      }));
      const realpath = jest.fn(async (filePath: string) => {
        if (filePath === '/usr/sbin/iptables') return '/usr/sbin/xtables-nft-multi';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });

      await expect(resolveTrustedNvxHostTool(
        'iptables',
        { lstat, realpath },
      )).resolves.toBe('/usr/sbin/xtables-nft-multi');
    });

    it('rejects a canonical tool target outside the trusted system directories', async () => {
      const lstat = jest.fn();
      const realpath = jest.fn(async (filePath: string) => {
        if (filePath === '/usr/sbin/iptables') return '/opt/untrusted/iptables';
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      });

      await expect(resolveTrustedNvxHostTool(
        'iptables',
        { lstat, realpath },
      )).rejects.toThrow(/required trusted NVX host tool/);
      expect(lstat).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['validation', NVX_VALIDATION_SIGNER_WORKFLOW],
    ['Copilot smoke', NVX_SMOKE_SIGNER_WORKFLOW],
    ['build-test smoke', NVX_BUILD_TEST_SIGNER_WORKFLOW],
    ['daily agent regression', NVX_AGENT_REGRESSION_SIGNER_WORKFLOW],
  ])('accepts the explicitly pinned %s workflow without weakening the default', async (_label, signer) => {
    const deps = dependencies({ readFile: signedManifestReader(signer) });

    await runNvxPreflight({ ...options, expectedSignerWorkflow: signer }, deps);

    expect(deps.verifyAttestation).toHaveBeenCalledWith(
      '/usr/bin/gh',
      snapshot().manifestPath,
      snapshot().bundlePath,
      signer,
    );
  });

  it('rejects signer overrides outside the pinned AWF workflows', async () => {
    await expect(runNvxPreflight({
      ...options,
      expectedSignerWorkflow: 'github/gh-aw-firewall/.github/workflows/untrusted.yml',
    }, dependencies())).rejects.toThrow(/Untrusted NVX artifact signer workflow/);
  });

  it.each([options.artifacts.nvx, snapshot().nvx])('requires an executable launcher at %s', async (launcher) => {
    const { lstat } = dependencies();
    const deps = dependencies({
      lstat: async filePath => filePath === launcher
        ? { ...await lstat(filePath), mode: 0o100400 }
        : lstat(filePath),
    });
    await expect(runNvxPreflight(options, deps)).rejects.toThrow(/nvx artifact must be executable/);
  });

  it('explains where to stage a missing launcher', async () => {
    const { lstat } = dependencies();
    const deps = dependencies({
      lstat: async filePath => {
        if (filePath === options.artifacts.nvx) {
          throw Object.assign(new Error('not found'), { code: 'ENOENT' });
        }
        return lstat(filePath);
      },
    });
    await expect(runNvxPreflight(options, deps)).rejects.toThrow(/stage the attested nvx executable beside openvmm/);
  });

  it('rejects source artifacts whose sizes do not match the manifest before copying', async () => {
    const { lstat } = dependencies();
    const deps = dependencies({
      lstat: async filePath => filePath === options.artifacts.kernel
        ? { ...await lstat(filePath), size: 101 }
        : lstat(filePath),
    });

    await expect(runNvxPreflight(options, deps)).rejects.toThrow(/source NVX kernel/);
    expect(deps.createSnapshot).not.toHaveBeenCalled();
  });

  it.each([
    ['non-Linux host', { platform: 'darwin' as NodeJS.Platform }, /Linux x86_64/],
    ['non-root execution', { effectiveUid: 501 }, /effective uid 0/],
    ['missing cgroup controller', {
      readFile: jest.fn(async (filePath: string) =>
        filePath === '/sys/fs/cgroup/cgroup.controllers'
          ? 'cpu memory'
          : filePath === '/proc/sys/kernel/seccomp/actions_avail'
            ? 'kill_process'
            : filePath === options.manifestPath
              ? manifest()
            : filePath === snapshot().manifestPath
              ? manifest()
              : Promise.reject(new Error(`unexpected read: ${filePath}`))),
    }, /controller: pids/],
  ])('fails closed for %s', async (_label, overrides, error) => {
    await expect(runNvxPreflight(
      options,
      dependencies(overrides),
    )).rejects.toThrow(error);
  });

  it.each([snapshot().nvx, snapshot().openvmm])('removes a snapshot if %s has a bad digest', async (artifact) => {
    const { sha256 } = dependencies();
    const deps = dependencies({
      sha256: async filePath => filePath === artifact ? 'f'.repeat(64) : sha256(filePath),
    });

    await expect(runNvxPreflight(options, deps)).rejects.toThrow(/digest changed/);
    expect(deps.removeSnapshot).toHaveBeenCalledWith(snapshot().directory);
  });

  it.each([
    { sizeBytes: 101 },
    { sha256: 'f'.repeat(64) },
  ])('removes the snapshot if the kernel manifest entry changes: %j', async (change) => {
    const changed = buildNvxArtifactManifest(DIGESTS);
    Object.assign(changed.artifacts.kernel, change);
    const { readFile } = dependencies();
    const deps = dependencies({
      readFile: async filePath => filePath === snapshot().manifestPath
        ? JSON.stringify(changed)
        : readFile(filePath),
    });

    await expect(runNvxPreflight(options, deps)).rejects.toThrow(/kernel artifact manifest changed/);
    expect(deps.sha256).not.toHaveBeenCalled();
    expect(deps.removeSnapshot).toHaveBeenCalledWith(snapshot().directory);
  });

  it('removes the snapshot before attestation if the snapshotCreated hook fails', async () => {
    const deps = dependencies();
    const error = new Error('snapshot registration failed');
    await expect(runNvxPreflight(options, deps, {
      beforeSnapshot: jest.fn(),
      snapshotCreated: jest.fn().mockRejectedValue(error),
    })).rejects.toBe(error);
    expect(deps.verifyAttestation).not.toHaveBeenCalled();
    expect(deps.removeSnapshot).toHaveBeenCalledWith(snapshot().directory);
  });

  it('rejects a snapshot outside the canonical per-run directory', async () => {
    const unexpected = {
      ...snapshot(),
      directory: '/var/lib/awf-nvx/trusted-artifacts/run-other',
    };
    const deps = dependencies({
      createSnapshot: jest.fn().mockResolvedValue(unexpected),
    });

    await expect(runNvxPreflight(options, deps)).rejects.toThrow(
      /snapshot directory must be/,
    );
    expect(deps.removeSnapshot).toHaveBeenCalledWith(snapshot().directory);
  });

  it('rejects artifact paths outside the canonical snapshot directory', async () => {
    const unexpected = {
      ...snapshot(),
      openvmm: '/opt/openvmm',
    };
    const deps = dependencies({
      createSnapshot: jest.fn().mockResolvedValue(unexpected),
    });

    await expect(runNvxPreflight(options, deps)).rejects.toThrow(
      /snapshot openvmm must be/,
    );
    expect(deps.verifyAttestation).not.toHaveBeenCalled();
  });
});
