import { TextDecoder } from 'util';
import { CLOUD_HYPERVISOR_ARTIFACT_RELEASE_TAG } from './artifact-manifest';
import {
  assertEnclaveRootfsConfiguration,
  enclaveArtifactRootfsPaths,
  enclaveRootfsArtifactForRole,
  parseCloudHypervisorEnclaveArtifactManifest,
  parseEnclaveArtifactManifestBytes,
} from './enclave-artifact-manifest';
import { hostPreflightReason } from './host-preflight-progress';

const digest = 'a'.repeat(64);
const releaseTag = CLOUD_HYPERVISOR_ARTIFACT_RELEASE_TAG;

function role(role: 'script' | 'agent'): Record<string, unknown> {
  return {
    file: 'enclave-rootfs.ext4',
    role,
    version: releaseTag,
    sha256: digest,
    sizeBytes: 4096,
    uid: 65534,
    gid: 65534,
    entrypoint: `/usr/local/bin/run-enclave-${role}`,
    sourceImage: `ghcr.io/github/gh-aw-firewall/cloud-hypervisor-enclave@sha256:${digest}`,
    sourceImageDigest: digest,
    sbom: {
      file: `enclave-${role}-rootfs.sbom.spdx.json`,
      sha256: digest,
    },
  };
}

function manifest(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    artifactType: 'awf-cloud-hypervisor-enclave-rootfs-set',
    architecture: 'x86_64',
    release: {
      repository: 'github/gh-aw-firewall',
      workflow: 'github/gh-aw-firewall/.github/workflows/release.yml',
      tag: releaseTag,
      sourceCommit: 'b'.repeat(40),
    },
    compatibility: {
      cloudHypervisorVersion: '53.0',
      kernelVersion: '6.1.141',
      supervisorVersion: releaseTag,
    },
    guestBase: {
      image: `ghcr.io/github/gh-aw-firewall/cloud-hypervisor-guest-base@sha256:${digest}`,
      imageId: `sha256:${digest}`,
    },
    rootfs: {
      script: role('script'),
      agent: role('agent'),
    },
    ...overrides,
  });
}

function legacyManifest(): string {
  return manifest({
    guestBase: undefined,
    rootfs: {
      script: {
        ...role('script'),
        file: 'enclave-script-rootfs.ext4',
        sourceImage: `ghcr.io/github/gh-aw-firewall/enclave-script@sha256:${digest}`,
      },
      agent: {
        ...role('agent'),
        file: 'enclave-agent-rootfs.ext4',
        sourceImage: `ghcr.io/github/gh-aw-firewall/enclave-agent@sha256:${'c'.repeat(64)}`,
        sourceImageDigest: 'c'.repeat(64),
        sha256: 'c'.repeat(64),
      },
    },
  });
}

function sharedV2(overrides: Record<string, unknown> = {}): string {
  const old = JSON.parse(manifest());
  return JSON.stringify({
    ...old,
    schemaVersion: 2,
    rootfs: {
      ...role('script'),
      role: undefined,
      entrypoint: undefined,
      sourceImageId: `sha256:${digest}`,
      sbom: { file: 'enclave-rootfs.sbom.spdx.json', sha256: digest },
    },
    entrypoints: {
      script: '/usr/local/bin/run-enclave-script',
      agent: '/usr/local/bin/run-enclave-agent',
    },
    ...overrides,
  });
}

describe('Cloud Hypervisor enclave artifact manifest', () => {
  it('classifies decoder failures before parsing', () => {
    const error = new TypeError('Invalid UTF-8');
    const decode = jest.spyOn(TextDecoder.prototype, 'decode').mockImplementationOnce(() => { throw error; });
    try {
      expect(() => parseEnclaveArtifactManifestBytes(Buffer.from([0xff]), releaseTag)).toThrow(error);
      expect(hostPreflightReason(error)).toBe('malformed-json');
    } finally {
      decode.mockRestore();
    }
  });

  it.each([
    { contents: manifest(), canonical: false },
    { contents: legacyManifest(), canonical: false },
    { contents: sharedV2(), canonical: true },
  ])('checks configured rootfs paths against the parsed manifest (canonical=$canonical)', ({ contents, canonical }) => {
    const parsed = parseEnclaveArtifactManifestBytes(Buffer.from(contents), releaseTag);
    const paths = enclaveArtifactRootfsPaths('/trusted', parsed);
    const options = {
      releaseTag, manifestPath: '/trusted/manifest.json', manifestBundlePath: '/trusted/bundle.jsonl',
      attestationToolPath: '/trusted/gh',
      scriptRootfsPath: paths.script, agentRootfsPath: paths.agent,
      ...(canonical ? { rootfsPath: paths.script } : {}),
    };
    expect(() => assertEnclaveRootfsConfiguration(options, parsed, paths)).not.toThrow();
    expect(() => assertEnclaveRootfsConfiguration({
      ...options, agentRootfsPath: '/trusted/wrong.ext4',
    }, parsed, paths)).toThrow('does not match the trusted manifest path');
    if (canonical) {
      expect(() => assertEnclaveRootfsConfiguration({
        ...options, rootfsPath: undefined,
      }, parsed, paths)).toThrow('Canonical enclave rootfs path is required');
    }
  });

  it.each(['v0.28.62', 'v0.28.63', 'v0.28.64', 'v0.28.65', 'v0.28.67', 'latest'])(
    'rejects a release outside the reviewed v0.28.66 compatibility pin: %s', tag => {
      expect(() => parseCloudHypervisorEnclaveArtifactManifest(manifest(), tag))
        .toThrow(/compatibility pin/);
    },
  );

  it.each([manifest(), legacyManifest(), sharedV2()])(
    'preserves validated release and compatibility metadata across layouts', contents => {
      const input = JSON.parse(contents);
      const parsed = parseCloudHypervisorEnclaveArtifactManifest(contents, releaseTag);
      expect(parsed.release).toEqual(input.release);
      expect(parsed.compatibility).toEqual(input.compatibility);
    },
  );

  it.each([
    ['', 'must be a non-empty string'],
    [null, 'must be a non-empty string'],
    [123, 'must be a non-empty string'],
    [['b'.repeat(40)], 'must be a non-empty string'],
    ['B'.repeat(40), 'must be a lowercase 40-character Git SHA'],
    ['b'.repeat(39), 'must be a lowercase 40-character Git SHA'],
    ['b'.repeat(41), 'must be a lowercase 40-character Git SHA'],
  ])('rejects an invalid source commit %j', (sourceCommit, expected) => {
    const input = JSON.parse(manifest());
    input.release.sourceCommit = sourceCommit;
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(JSON.stringify(input), releaseTag))
      .toThrow(`manifest.release.sourceCommit ${expected}`);
  });

  it.each([
    ['release', 'repository'],
    ['release', 'workflow'],
    ['release', 'tag'],
    ['release', 'sourceCommit'],
    ['compatibility', 'cloudHypervisorVersion'],
    ['compatibility', 'kernelVersion'],
    ['compatibility', 'supervisorVersion'],
  ])('rejects a missing pin field %s.%s', (section, field) => {
    const input = JSON.parse(manifest());
    delete input[section][field];
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(JSON.stringify(input), releaseTag))
      .toThrow(`manifest.${section} must contain exactly:`);
  });

  it.each([
    ['candidate', 'test-cloud-hypervisor.yml', 'Candidate enclave manifest requires the exact compiled source and shared schema'],
    ['regression', 'daily-agent-runtime-regression.yml', 'Regression enclave artifacts require the shared rootfs from the compiled main commit'],
  ])('enforces the %s compiled commit and shared schema pins', (profile, workflowFile, expected) => {
    const sourceCommit = 'b'.repeat(40);
    const tag = `v0.0.0-${profile}.${sourceCommit}`;
    const workflow = `github/gh-aw-firewall/.github/workflows/${workflowFile}`;
    jest.isolateModules(() => {
      jest.doMock('./artifact-compatibility.json', () => ({ releaseTag: tag, signerWorkflow: workflow }));
      try {
        const pins: typeof import('./enclave-artifact-manifest-pins') =
          jest.requireActual('./enclave-artifact-manifest-pins');
        const release = { repository: 'github/gh-aw-firewall', workflow, tag, sourceCommit };
        expect(pins.parseRelease(release, 2, tag)).toEqual(release);
        expect(() => pins.parseRelease(release, 1, tag)).toThrow(expected);
        expect(() => pins.parseRelease({ ...release, sourceCommit: 'c'.repeat(40) }, 2, tag))
          .toThrow(expected);
      } finally {
        jest.dontMock('./artifact-compatibility.json');
      }
    });
  });

  it('binds both role entrypoints to the same enclave rootfs', () => {
    const parsed = parseCloudHypervisorEnclaveArtifactManifest(manifest(), releaseTag);
    expect(enclaveRootfsArtifactForRole(parsed, 'script')).toEqual(
      expect.objectContaining({
        file: 'enclave-rootfs.ext4',
        role: 'script',
        uid: 65534,
        gid: 65534,
        entrypoint: '/usr/local/bin/run-enclave-script',
        sizeBytes: 4096,
      }),
    );
    expect(enclaveRootfsArtifactForRole(parsed, 'agent')).toEqual(
      expect.objectContaining({
        file: 'enclave-rootfs.ext4',
        role: 'agent',
        entrypoint: '/usr/local/bin/run-enclave-agent',
      }),
    );
  });

  it('accepts the pinned legacy role-specific rootfs layout', () => {
    const parsed = parseCloudHypervisorEnclaveArtifactManifest(legacyManifest(), releaseTag);
    expect(parsed.guestBase).toBeUndefined();
    expect(enclaveRootfsArtifactForRole(parsed, 'script').file)
      .toBe('enclave-script-rootfs.ext4');
    expect(enclaveRootfsArtifactForRole(parsed, 'agent').file)
      .toBe('enclave-agent-rootfs.ext4');
  });

  it('accepts one shared v2 filesystem and fixed distinct role entrypoints', () => {
    const parsed = parseCloudHypervisorEnclaveArtifactManifest(sharedV2(), releaseTag);
    expect(parsed.schemaVersion).toBe(2);
    expect(parsed.rootfs.script.sha256).toBe(parsed.rootfs.agent.sha256);
    expect(parsed.rootfs.script.sbom.file).toBe('enclave-rootfs.sbom.spdx.json');
    expect(parsed.rootfs.agent.entrypoint).toBe('/usr/local/bin/run-enclave-agent');
  });

  it.each([
    ['unexpected rootfs field', { rootfs: { ...role('script'), unexpected: 1 } }, /must contain exactly/],
    ['missing base', { guestBase: undefined }, /must contain exactly/],
    ['wrong entrypoint', {
      entrypoints: { script: '/bin/sh', agent: '/usr/local/bin/run-enclave-agent' },
    }, /entrypoints.script/],
    ['invalid Docker config ID', {
      rootfs: {
        ...role('script'), role: undefined, entrypoint: undefined,
        sourceImageId: 'sha256:invalid',
        sbom: { file: 'enclave-rootfs.sbom.spdx.json', sha256: digest },
      },
    }, /sourceImageId/],
    ['array Docker config ID', {
      rootfs: {
        ...role('script'), role: undefined, entrypoint: undefined,
        sourceImageId: [`sha256:${digest}`],
        sbom: { file: 'enclave-rootfs.sbom.spdx.json', sha256: digest },
      },
    }, /sourceImageId/],
    ['unexpected entrypoint', {
      entrypoints: { script: '/usr/local/bin/run-enclave-script', agent: '/usr/local/bin/run-enclave-agent', other: '/bin/sh' },
    }, /entrypoints must contain exactly/],
  ])('rejects invalid v2 %s', (_name, overrides, expected) => {
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(sharedV2(overrides), releaseTag))
      .toThrow(expected);
  });

  it('rejects role entries that do not share the exact same rootfs and source image', () => {
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(manifest({
      rootfs: {
        script: role('script'),
        agent: { ...role('agent'), sha256: 'c'.repeat(64) },
      },
    }), releaseTag)).toThrow(/same enclave guest image and rootfs/);
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(manifest({
      rootfs: {
        script: role('script'),
        agent: { ...role('agent'), sourceImageDigest: 'c'.repeat(64) },
      },
    }), releaseTag)).toThrow(/same enclave guest image and rootfs/);
  });

  it.each([
    ['wrong role', { ...role('script'), role: 'agent' }, /role must be script/],
    ['wrong file', { ...role('script'), file: 'rootfs.ext4' }, /file must be enclave-rootfs/],
    ['wrong entrypoint', { ...role('script'), entrypoint: '/bin/sh' }, /entrypoint/],
    ['wrong version', { ...role('script'), version: 'v0.0.0' }, /version must match/],
    ['wrong uid', { ...role('script'), uid: 0 }, /fixed uid\/gid/],
    ['empty image digest', { ...role('script'), sourceImageDigest: '' }, /non-empty string/],
    ['invalid digest', { ...role('script'), sha256: 'invalid' }, /lowercase SHA-256/],
    ['mutable image', { ...role('script'), sourceImage: 'enclave-script:latest' }, /release-pinned/],
    ['zero size', { ...role('script'), sizeBytes: 0 }, /positive safe integer/],
    ['fractional size', { ...role('script'), sizeBytes: 1.5 }, /positive safe integer/],
    ['non-object SBOM', { ...role('script'), sbom: null }, /sbom must be a JSON object/],
    ['wrong SBOM file', {
      ...role('script'),
      sbom: { file: 'agent.spdx.json', sha256: digest },
    }, /sbom.file must be enclave-script/],
    ['unknown role field', { ...role('script'), unexpected: true }, /must contain exactly/],
  ])('rejects script role confusion: %s', (_name, script, expected) => {
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(manifest({
      rootfs: { script, agent: role('agent') },
    }), releaseTag)).toThrow(expected);
  });

  it('rejects stale releases, signer substitution, and unknown metadata', () => {
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(manifest(), 'v0.0.0'))
      .toThrow(/must match this AWF release/);
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(manifest({
      release: {
        repository: 'attacker/repo',
        workflow: 'github/gh-aw-firewall/.github/workflows/release.yml',
        tag: releaseTag,
        sourceCommit: 'b'.repeat(40),
      },
    }), releaseTag)).toThrow(/release.repository/);
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(manifest({
      unexpected: true,
    }), releaseTag)).toThrow(/must contain exactly/);
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(manifest({
      compatibility: {
        cloudHypervisorVersion: '53.0',
        kernelVersion: '6.1.142',
        supervisorVersion: releaseTag,
      },
    }), releaseTag)).toThrow(/requires kernel 6\.1\.141/);
  });

  it.each([
    ['invalid JSON', '{', /not valid JSON/],
    ['array document', '[]', /must be a JSON object/],
    ['wrong schema', manifest({ schemaVersion: 3 }), /schemaVersion must be 1 or 2/],
    ['wrong artifact type', manifest({ artifactType: 'other' }), /artifactType/],
    ['wrong architecture', manifest({ architecture: 'aarch64' }), /architecture/],
    ['non-object release', manifest({ release: null }), /release must be a JSON object/],
    ['unknown release field', manifest({
      release: {
        repository: 'github/gh-aw-firewall',
        workflow: 'github/gh-aw-firewall/.github/workflows/release.yml',
        tag: releaseTag,
        sourceCommit: 'b'.repeat(40),
        unexpected: true,
      },
    }), /release must contain exactly/],
    ['wrong workflow', manifest({
      release: {
        repository: 'github/gh-aw-firewall',
        workflow: 'attacker/release.yml',
        tag: releaseTag,
        sourceCommit: 'b'.repeat(40),
      },
    }), /release.workflow/],
    ['wrong manifest release', manifest({
      release: {
        repository: 'github/gh-aw-firewall',
        workflow: 'github/gh-aw-firewall/.github/workflows/release.yml',
        tag: 'v0.0.0',
        sourceCommit: 'b'.repeat(40),
      },
    }), /release mismatch/],
    ['invalid source commit', manifest({
      release: {
        repository: 'github/gh-aw-firewall',
        workflow: 'github/gh-aw-firewall/.github/workflows/release.yml',
        tag: releaseTag,
        sourceCommit: 'not-a-commit',
      },
    }), /40-character Git SHA/],
    ['non-object compatibility', manifest({ compatibility: [] }), /compatibility must be a JSON object/],
    ['unknown compatibility field', manifest({
      compatibility: {
        cloudHypervisorVersion: '53.0',
        kernelVersion: '6.1.141',
        supervisorVersion: releaseTag,
        unexpected: true,
      },
    }), /compatibility must contain exactly/],
    ['wrong Cloud Hypervisor version', manifest({
      compatibility: {
        cloudHypervisorVersion: '52.0',
        kernelVersion: '6.1.141',
        supervisorVersion: releaseTag,
      },
    }), /requires Cloud Hypervisor 53\.0/],
    ['wrong supervisor version', manifest({
      compatibility: {
        cloudHypervisorVersion: '53.0',
        kernelVersion: '6.1.141',
        supervisorVersion: 'v0.0.0',
      },
    }), /supervisorVersion/],
    ['non-object rootfs', manifest({ rootfs: null }), /rootfs must be a JSON object/],
    ['missing rootfs role', manifest({ rootfs: { script: role('script') } }), /rootfs must contain exactly/],
  ])('rejects malformed manifest structure: %s', (_name, contents, expected) => {
    expect(() => parseCloudHypervisorEnclaveArtifactManifest(
      contents,
      releaseTag,
    )).toThrow(expected);
  });
});
