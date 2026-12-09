import { validateNvxConfinementPaths } from './confinement-path-policy';

const RUN_ID = 'a'.repeat(32);

function options(overrides: {
  systemReadOnlyPaths?: readonly string[];
  shareRoots?: readonly {
    source: string;
    jailPath: string;
    mode: 'ro' | 'rw';
  }[];
} = {}) {
  return {
    nvxRoot: `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}`,
    runDirectory: `/var/lib/awf-nvx/runs/${RUN_ID}`,
    systemReadOnlyPaths: overrides.systemReadOnlyPaths ?? ['/usr', '/bin', '/usr'],
    shareRoots: overrides.shareRoots,
  };
}

describe('NVX confinement path policy', () => {
  it('normalizes read-only roots and accepts canonical run-scoped roots', () => {
    expect(validateNvxConfinementPaths(options())).toEqual({
      nvxRoot: `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}`,
      runDirectory: `/var/lib/awf-nvx/runs/${RUN_ID}`,
      readOnlyPaths: ['/bin', '/usr'],
      shareRoots: [],
    });
  });

  it('rejects system roots outside the explicit allowlist', () => {
    expect(() => validateNvxConfinementPaths(options({
      systemReadOnlyPaths: ['/usr', '/home/runner'],
    }))).toThrow('NVX filesystem jail rejects system root: /home/runner');
  });

  it('rejects overlapping or non-canonical caller share roots', () => {
    expect(() => validateNvxConfinementPaths(options({
      shareRoots: [{
        source: `/var/lib/awf-nvx/trusted-artifacts/run-${RUN_ID}/child`,
        jailPath: '/mnt/awf-nvx-shares/workspace',
        mode: 'rw',
      }],
    }))).toThrow('NVX trusted artifact root and run directory must not overlap');

    expect(() => validateNvxConfinementPaths(options({
      shareRoots: [{
        source: '/workspace',
        jailPath: '/mnt/untrusted/workspace',
        mode: 'rw',
      }],
    }))).toThrow('NVX share jail path is outside the canonical root');
  });

  it('rejects overlapping share sources and targets', () => {
    expect(() => validateNvxConfinementPaths(options({
      shareRoots: [
        { source: '/workspace', jailPath: '/mnt/awf-nvx-shares/workspace', mode: 'rw' },
        { source: '/workspace/project', jailPath: '/mnt/awf-nvx-shares/project', mode: 'ro' },
      ],
    }))).toThrow('NVX trusted artifact root and run directory must not overlap');

    expect(() => validateNvxConfinementPaths(options({
      shareRoots: [
        { source: '/workspace-one', jailPath: '/mnt/awf-nvx-shares/workspace', mode: 'rw' },
        { source: '/workspace-two', jailPath: '/mnt/awf-nvx-shares/workspace/project', mode: 'ro' },
      ],
    }))).toThrow('NVX trusted artifact root and run directory must not overlap');
  });
});
