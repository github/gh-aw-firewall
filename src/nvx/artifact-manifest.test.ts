import { readFileSync } from 'fs';
import * as path from 'path';
import {
  NVX_ARTIFACT_RELEASE_TAG,
  NVX_AGENT_REGRESSION_SIGNER_WORKFLOW,
  NVX_CANARY_SIGNER_WORKFLOW,
  NVX_CAMPAIGN_SIGNER_WORKFLOW,
  NVX_COMMIT,
  NVX_OPENVMM_COMMIT,
  NVX_RELEASE_TAG,
  assertNvxArtifactBasenames,
  parseNvxArtifactManifest,
} from './artifact-manifest';
import { buildNvxArtifactManifest as manifest } from './test-fixtures.test-utils';

describe('NVX artifact manifest', () => {
  it('builds independent manifests for mutation-based tests', () => {
    const unchanged = JSON.stringify(manifest());
    const value = manifest();
    value.release.workflow = 'untrusted';
    value.upstream.nvxCommit = 'b'.repeat(40);
    value.artifacts.openvmm.sha256 = 'f'.repeat(64);
    value.artifacts.kernel.file = 'other';
    value.artifacts.initramfs.sizeBytes = 0;
    expect(JSON.stringify(manifest())).toBe(unchanged);
  });

  it('overrides artifact digests without changing other fixture defaults', () => {
    const expected = manifest();
    const digests = {
      nvx: 'c'.repeat(64),
      openvmm: 'f'.repeat(64),
      kernel: 'e'.repeat(64),
      initramfs: 'd'.repeat(64),
    };
    expected.artifacts.openvmm.sha256 = digests.openvmm;
    expect(manifest({ openvmm: digests.openvmm })).toEqual(expected);
    expected.artifacts.nvx.sha256 = digests.nvx;
    expected.artifacts.kernel.sha256 = digests.kernel;
    expected.artifacts.initramfs.sha256 = digests.initramfs;
    expect(manifest(digests)).toEqual(expected);
  });

  it('pins the expected NVX release and source revisions', () => {
    expect({
      releaseTag: NVX_RELEASE_TAG,
      nvxCommit: NVX_COMMIT,
      openvmmCommit: NVX_OPENVMM_COMMIT,
    }).toEqual({
      releaseTag: 'v0.1.0-dev.5597d33c7432',
      nvxCommit: '5597d33c7432ab29ddd89d2ac2d07301dc568a7c',
      openvmmCommit: 'a3e4afb6dec1c655b39c510dd3211fa64044f09c',
    });
  });

  it('binds the AWF attestation to the pinned NVX and OpenVMM sources', () => {
    expect(parseNvxArtifactManifest(
      JSON.stringify(manifest()),
      NVX_ARTIFACT_RELEASE_TAG,
    )).toEqual(manifest());
  });

  it('accepts the daily regression signer only when explicitly selected', () => {
    const value = manifest();
    value.release.workflow = NVX_AGENT_REGRESSION_SIGNER_WORKFLOW;
    expect(parseNvxArtifactManifest(
      JSON.stringify(value),
      NVX_ARTIFACT_RELEASE_TAG,
      NVX_AGENT_REGRESSION_SIGNER_WORKFLOW,
    )).toEqual(value);
    expect(() => parseNvxArtifactManifest(
      JSON.stringify(value),
      NVX_ARTIFACT_RELEASE_TAG,
    )).toThrow(/release.workflow/);
    expect(() => parseNvxArtifactManifest(
      JSON.stringify(value),
      NVX_ARTIFACT_RELEASE_TAG,
      'github/gh-aw-firewall/.github/workflows/untrusted.yml',
    )).toThrow(/Untrusted NVX artifact signer/);
  });

  it.each([
    '.github/workflows/nvx-phase-0-feasibility.md',
    '.github/workflows/nvx-phase-0-feasibility.lock.yml',
    '.github/workflows/nvx-phase-3b-live-kvm.yml',
    '.github/workflows/nvx-phase-4-canary.yml',
    '.github/workflows/release.yml',
    '.github/workflows/smoke-nvx-build-test.md',
    '.github/workflows/smoke-nvx-build-test.lock.yml',
    '.github/workflows/smoke-nvx-copilot.md',
    '.github/workflows/smoke-nvx-copilot.lock.yml',
    '.github/workflows/smoke-verify-release-nvx-assets.md',
    '.github/workflows/smoke-verify-release-nvx-assets.lock.yml',
    'scripts/ci/nvx-phase4-provision-nvx.sh',
    'scripts/ci/prepare-agent-regression-nvx.sh',
    'docs/nvx-security-design.md',
  ])('keeps the upstream identity synchronized in %s', (file) => {
    const source = readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
    expect(source).toContain(NVX_RELEASE_TAG);
    expect(source).toContain(NVX_COMMIT);
    expect(source).toContain(NVX_OPENVMM_COMMIT);
    if (!file.includes('smoke-verify-release')) {
      expect(source).toContain(
        '751d8bcc9de0ffbe85e6cd737f6de395f5214b47671fe52618b3f158d5df25b1',
      );
    }
    expect(source).not.toContain('be859aa77ffa');
    expect(source).not.toContain('762bc1c7a203');
    expect(source).not.toContain('ad6bf948d84d');
    expect(source).not.toContain('13504aa3497c');
    expect(source).not.toContain('b58040ee46c6');
    expect(source).not.toContain('df8ad7aaeeee');
  });

  it.each([
    '.github/workflows/nvx-phase-4-benchmark.yml',
    'docs/nvx-promotion-thresholds.json',
    'docs/nvx-promotion-evaluation.md',
  ])('measures the pinned release in the promotion baseline in %s', (file) => {
    const source = readFileSync(path.resolve(__dirname, '../..', file), 'utf8');
    expect(source).toContain(`microsoft/nvx@${NVX_RELEASE_TAG}`);
    expect(source).not.toContain('be859aa77ffa');
  });

  it('uses the packaged launcher and verifies supervised run support in feasibility workflows', () => {
    const phase0 = readFileSync(path.resolve(
      __dirname, '../../.github/workflows/nvx-phase-0-feasibility.md',
    ), 'utf8');
    expect(phase0.match(/bin\/nvx" \\\n\s+sandbox run/g)).toHaveLength(2);
    expect(phase0).not.toMatch(/nvx\.py\s+\\?\s*sandbox/);
    const phase3b = readFileSync(path.resolve(
      __dirname, '../../.github/workflows/nvx-phase-3b-live-kvm.yml',
    ), 'utf8');
    expect(phase3b).toContain('"$package_dir/nvx" sandbox --help');
    expect(phase3b).toContain('--json-status-fd --block-fd');
    expect(phase3b).not.toContain('nvx_tools/sandbox.py');
    expect(phase3b).toContain('AWF_NVX_PACKAGE_ROOT: ${{ runner.temp }}/nvx-package/nvx-0.1.0-linux-kvm');
    expect(phase3b).toContain('Download and verify full pinned NVX package');
    expect(phase3b).toContain('test -s "$extracted/SOURCE-MANIFEST.json"');
    expect(phase3b).toContain('test -x "$extracted/bin/nvx"');
    expect(phase3b).toContain('scripts/ci/nvx-release-contract.test.ts');
  });

  it('trusts the bounded Phase 4 canary signer workflow', () => {
    const value = manifest();
    value.release.workflow = NVX_CANARY_SIGNER_WORKFLOW;
    expect(parseNvxArtifactManifest(
      JSON.stringify(value),
      NVX_ARTIFACT_RELEASE_TAG,
      NVX_CANARY_SIGNER_WORKFLOW,
    )).toEqual(value);
  });

  it('trusts only the exact Phase 4 campaign signer workflow', () => {
    const value = manifest();
    value.release.workflow = NVX_CAMPAIGN_SIGNER_WORKFLOW;
    expect(parseNvxArtifactManifest(
      JSON.stringify(value),
      NVX_ARTIFACT_RELEASE_TAG,
      NVX_CAMPAIGN_SIGNER_WORKFLOW,
    )).toEqual(value);

    value.release.workflow = `${NVX_CAMPAIGN_SIGNER_WORKFLOW}-other`;
    expect(() => parseNvxArtifactManifest(
      JSON.stringify(value),
      NVX_ARTIFACT_RELEASE_TAG,
      value.release.workflow,
    )).toThrow(/Untrusted NVX artifact signer workflow/);
  });

  it.each([
    ['release tag', () => {
      const value = manifest();
      value.upstream.releaseTag = 'v0.1.0-dev.be859aa77ffa';
      return value;
    }, /releaseTag/],
    ['NVX commit', () => {
      const value = manifest();
      value.upstream.nvxCommit = 'be859aa77ffa7a20f9ef50f68c5386acdfca9955';
      return value;
    }, /nvxCommit/],
    ['OpenVMM commit', () => {
      const value = manifest();
      value.upstream.openvmmCommit = '762bc1c7a203b16aee752324d6a4ab0bde1a713a';
      return value;
    }, /openvmmCommit/],
    ['artifact role', () => {
      const value = manifest();
      value.artifacts.kernel.file = 'openvmm';
      return value;
    }, /kernel\.file/],
    ['missing launcher', () => {
      const value = manifest();
      return { ...value, artifacts: { ...value.artifacts, nvx: undefined } };
    }, /manifest\.artifacts must contain exactly/],
    ['launcher filename', () => {
      const value = manifest();
      value.artifacts.nvx.file = 'bin/nvx';
      return value;
    }, /nvx\.file/],
    ['launcher size', () => {
      const value = manifest();
      value.artifacts.nvx.sizeBytes = (64 * 1024 * 1024) + 1;
      return value;
    }, /nvx\.sizeBytes/],
    ['artifact size', () => {
      const value = manifest();
      value.artifacts.openvmm.sizeBytes = (1024 * 1024 * 1024) + 1;
      return value;
    }, /openvmm\.sizeBytes/],
    ['unexpected field', () => ({
      ...manifest(),
      fallbackUrl: 'https://example.invalid',
    }), /contain exactly/],
  ])('rejects an invalid %s', (_label, build, error) => {
    expect(() => parseNvxArtifactManifest(
      JSON.stringify(build()),
      NVX_ARTIFACT_RELEASE_TAG,
    )).toThrow(error);
  });

  it('accepts an OpenVMM artifact at the bounded 1 GiB ceiling', () => {
    const value = manifest();
    value.artifacts.openvmm.sizeBytes = 1024 * 1024 * 1024;
    expect(parseNvxArtifactManifest(
      JSON.stringify(value),
      NVX_ARTIFACT_RELEASE_TAG,
    ).artifacts.openvmm.sizeBytes).toBe(1024 * 1024 * 1024);
  });

  it('rejects artifacts from another AWF release', () => {
    expect(() => parseNvxArtifactManifest(
      JSON.stringify(manifest()),
      'v0.0.0',
    )).toThrow(/must match this AWF release/);
  });

  it('requires role-specific artifact basenames', () => {
    const parsed = parseNvxArtifactManifest(
      JSON.stringify(manifest()),
      NVX_ARTIFACT_RELEASE_TAG,
    );
    expect(() => assertNvxArtifactBasenames(parsed, {
      nvx: '/trusted/nvx',
      openvmm: '/trusted/openvmm',
      kernel: '/trusted/vmlinux',
      initramfs: '/trusted/not-initramfs',
    })).toThrow(/initramfs artifact must be named/);
  });
});
