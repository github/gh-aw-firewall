import type { WrapperConfig } from '../types';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { validateEnclavesConfig } from '../enclave/preflight';
import * as hostEligibility from './host-eligibility';
import { makeCloudHypervisorPreviewConfig } from './test-fixtures.test-utils';
import {
  applyDetectedSelfHostedCloudHypervisorProfile,
  assertCloudHypervisorPreSecurityCompatibility,
  assertCloudHypervisorRuntimeCompatibility,
  assertCloudHypervisorSelection,
  isPrimaryCloudHypervisorRuntime,
  requiresCloudHypervisorInfrastructure,
  requireCloudHypervisorConfig,
  usesCloudHypervisorEnclaveRuntime,
} from './runtime-validation';

const digest = 'a'.repeat(64);

function config(overrides: Partial<WrapperConfig> = {}): WrapperConfig {
  return {
    workDir: '/tmp/awf',
    containerRuntime: 'cloud-hypervisor',
    networkIsolation: true,
    legacySecurity: false,
    enableApiProxy: true,
    enableDind: false,
    enableHostAccess: false,
    tty: false,
    cloudHypervisor: makeCloudHypervisorPreviewConfig({ artifactReleaseTag: 'v0.23.1' }),
    ...overrides,
  } as WrapperConfig;
}

function acceptanceConfig(artifactReleaseTag: string): WrapperConfig {
  return config({
    cloudHypervisor: makeCloudHypervisorPreviewConfig({ artifactReleaseTag }),
    enclaves: normalizeEnclavesConfig([{
      script: {},
      runtime: 'cloud-hypervisor',
      repos: [{ repo: 'github/gh-aw-firewall', sensitivity: 'public' }],
      maxInvocations: 1,
    }]),
  });
}

describe('Cloud Hypervisor runtime validation', () => {
  let eligibilitySpy: jest.SpyInstance;

  beforeEach(() => {
    eligibilitySpy = jest.spyOn(hostEligibility, 'assertGithubHostedRunnerEligibility')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    eligibilitySpy.mockRestore();
  });

  const custom = makeCloudHypervisorPreviewConfig({
    rootfsPath: undefined,
    customRootfsPath: '/opt/custom.ext4',
    customRootfsSha256: digest,
    customRootfsAttestationRepo: 'octo/images',
    customRootfsSignerWorkflow: 'octo/images/.github/workflows/build.yml',
  });

  it('accepts a custom primary instead of a release rootfs only with the normal isolation gates', () => {
    const valid = config({ cloudHypervisor: custom });
    expect(() => assertCloudHypervisorRuntimeCompatibility(valid)).not.toThrow();
    expect(eligibilitySpy).toHaveBeenCalled();
    for (const override of [
      { enableHostAccess: true }, { enableApiProxy: false }, { networkIsolation: false },
      { enableDind: true }, { volumeMounts: ['/host:/guest'] },
    ]) {
      expect(() => assertCloudHypervisorRuntimeCompatibility({ ...valid, ...override })).toThrow();
    }
    expect(() => assertCloudHypervisorSelection({ ...valid, containerRuntime: 'gvisor' })).toThrow(/primary/);
    expect(() => assertCloudHypervisorRuntimeCompatibility({
      ...acceptanceConfig('v0.23.1'), cloudHypervisor: custom,
    })).toThrow(/without enclaves/);
  });

  it.each([
    { customRootfsPath: undefined }, { customRootfsPath: 'relative.ext4' },
    { customRootfsSha256: undefined }, { customRootfsSha256: '${{ inputs.digest }}' },
    { customRootfsAttestationRepo: undefined }, { customRootfsAttestationRepo: '${{ github.repository }}' },
    { customRootfsSignerWorkflow: undefined }, { customRootfsSignerWorkflow: 'octo/images/.github/workflows/*.yml' },
    { customRootfsSignerWorkflow: 'other/repo/.github/workflows/build.yml' },
    { selfHosted: true }, { developmentAllowUnattestedArtifacts: true }, { sha256: { rootfs: digest } },
    { artifactManifestPath: undefined }, { artifactManifestBundlePath: undefined }, { artifactReleaseTag: undefined },
  ])('fails closed on invalid custom guest settings: %j', override => {
    expect(() => assertCloudHypervisorRuntimeCompatibility(config({
      cloudHypervisor: { ...custom, ...override },
    }))).toThrow(/Custom rootfs|artifact manifest/);
  });

  it('admits standalone VM servers outside acceptance workflows and requires a boot rootfs', () => {
    const server = config({
      enclaves: normalizeEnclavesConfig([{ server: {
        image: `ghcr.io/example/server@sha256:${digest}`, port: 8080, healthcheck: '/', runtime: 'cloud-hypervisor',
      } }]),
    });
    expect(usesCloudHypervisorEnclaveRuntime(server)).toBe(true);
    expect(validateEnclavesConfig(server)).toEqual([]);
    expect(() => assertCloudHypervisorSelection(server)).not.toThrow();
    expect(() => assertCloudHypervisorRuntimeCompatibility(server)).not.toThrow();
    expect(() => assertCloudHypervisorRuntimeCompatibility(server, {
      ...server.cloudHypervisor!, rootfsPath: undefined,
    })).toThrow(/rootfs/);
    expect(() => assertCloudHypervisorSelection({ ...server, cloudHypervisor: undefined })).toThrow(/configuration/);
    const mixed = { ...server, containerRuntime: 'docker' };
    expect(() => assertCloudHypervisorSelection(mixed)).toThrow(/server backend/);
    expect(() => assertCloudHypervisorPreSecurityCompatibility(mixed)).toThrow(/server backend/);
    expect(() => assertCloudHypervisorRuntimeCompatibility({ ...server, enableApiProxy: false }))
      .toThrow(/credential isolation/);
    server.enclaves!.executors.script.enabled = true;
    server.enclaves!.executors.script.runtime = 'cloud-hypervisor';
    expect(() => assertCloudHypervisorPreSecurityCompatibility(server)).toThrow(/reserved/);
  });

  it('accepts only a complete explicitly selected preview on an eligible host', () => {
    const valid = config();
    expect(() => assertCloudHypervisorSelection(valid)).not.toThrow();
    expect(() => assertCloudHypervisorRuntimeCompatibility(valid)).not.toThrow();
    expect(eligibilitySpy).toHaveBeenCalled();
    expect(requireCloudHypervisorConfig(valid)).toBe(valid.cloudHypervisor);

    expect(() => assertCloudHypervisorSelection(config({
      containerRuntime: 'gvisor',
    }))).toThrow(/require either --container-runtime cloud-hypervisor/);
    expect(() => requireCloudHypervisorConfig(config({
      containerRuntime: 'gvisor',
    }))).toThrow(/resolved without Cloud Hypervisor runtime configuration/);
  });

  it('rejects a Cloud Hypervisor script executor alongside Docker workloads', () => {
    const chScriptWithDockerAgent = config({
      containerRuntime: 'docker',
      enableApiProxy: false,
      tty: true,
      volumeMounts: ['/tmp:/tmp'],
      enclaves: normalizeEnclavesConfig([{
        script: {},
        runtime: 'cloud-hypervisor',
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      }, {
        agent: { model: 'gpt-5.3-codex' },
        runtime: 'docker',
      }]),
    });

    expect(isPrimaryCloudHypervisorRuntime(chScriptWithDockerAgent)).toBe(false);
    expect(usesCloudHypervisorEnclaveRuntime(chScriptWithDockerAgent)).toBe(true);
    expect(requiresCloudHypervisorInfrastructure(chScriptWithDockerAgent)).toBe(true);
    expect(() => assertCloudHypervisorSelection(chScriptWithDockerAgent)).toThrow(/one sandbox backend/);
    expect(() => assertCloudHypervisorPreSecurityCompatibility(chScriptWithDockerAgent)).toThrow(/one sandbox backend/);
    expect(() => assertCloudHypervisorRuntimeCompatibility(chScriptWithDockerAgent)).toThrow(/one sandbox backend/);
    expect(requireCloudHypervisorConfig(chScriptWithDockerAgent))
      .toBe(chScriptWithDockerAgent.cloudHypervisor);
  });

  it.each([
    { kind: 'script', entry: { script: {} } },
    { kind: 'agent', entry: { agent: { model: 'trusted-model' } } },
  ])('rejects a Cloud Hypervisor $kind enclave under Docker before checking artifacts', ({ entry }) => {
    const enclaveOnly = config({
      containerRuntime: 'docker',
      enclaves: normalizeEnclavesConfig([{
        ...entry,
        runtime: 'cloud-hypervisor',
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      }]),
      cloudHypervisor: { ...config().cloudHypervisor!, rootfsPath: undefined },
    });
    expect(() => assertCloudHypervisorRuntimeCompatibility(enclaveOnly)).toThrow(/one sandbox backend/);
    expect(() => assertCloudHypervisorRuntimeCompatibility({
      ...enclaveOnly,
      cloudHypervisor: { ...enclaveOnly.cloudHypervisor!, developmentAllowUnattestedArtifacts: true },
    })).toThrow(/one sandbox backend/);
    expect(() => assertCloudHypervisorRuntimeCompatibility({
      ...enclaveOnly,
      cloudHypervisor: { ...enclaveOnly.cloudHypervisor!, kernelPath: undefined },
    })).toThrow(/one sandbox backend/);
  });

  it('still requires a primary rootfs when the primary Cloud Hypervisor runtime is selected', () => {
    expect(() => assertCloudHypervisorRuntimeCompatibility(config({
      cloudHypervisor: { ...config().cloudHypervisor!, rootfsPath: undefined },
    }))).toThrow(/explicit kernel, rootfs, and guest supervisor/);
  });

  it('rejects a Cloud Hypervisor agent executor alongside Docker scripts even with API-proxy isolation', () => {
    const chAgentWithDockerScript = config({
      containerRuntime: 'docker',
      enableApiProxy: false,
      enclaves: normalizeEnclavesConfig([{
        script: {},
        runtime: 'docker',
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      }, {
        agent: { model: 'gpt-5.3-codex' },
        runtime: 'cloud-hypervisor',
      }]),
    });

    expect(isPrimaryCloudHypervisorRuntime(chAgentWithDockerScript)).toBe(false);
    expect(usesCloudHypervisorEnclaveRuntime(chAgentWithDockerScript)).toBe(true);
    expect(requiresCloudHypervisorInfrastructure(chAgentWithDockerScript)).toBe(true);
    expect(() => assertCloudHypervisorSelection(chAgentWithDockerScript)).toThrow(/one sandbox backend/);
    expect(() => assertCloudHypervisorPreSecurityCompatibility(chAgentWithDockerScript)).toThrow(/one sandbox backend/);
    expect(() => assertCloudHypervisorRuntimeCompatibility(chAgentWithDockerScript))
      .toThrow(/API proxy credential isolation/);
    expect(() => assertCloudHypervisorRuntimeCompatibility({
      ...chAgentWithDockerScript,
      enableApiProxy: true,
    })).toThrow(/one sandbox backend/);
  });

  it('requires top-level configuration for an enclave-only selection', () => {
    const enclaveOnly = config({
      containerRuntime: 'docker',
      cloudHypervisor: undefined,
      enclaves: normalizeEnclavesConfig([{
        script: {},
        runtime: 'cloud-hypervisor',
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      }]),
    });

    expect(() => assertCloudHypervisorSelection(enclaveOnly))
      .toThrow(/one sandbox backend/);
  });

  it('rejects an ineligible host even with otherwise-complete configuration', () => {
    eligibilitySpy.mockImplementation(() => {
      throw new Error('Cloud Hypervisor is supported only inside GitHub Actions runs');
    });
    expect(() => assertCloudHypervisorRuntimeCompatibility(config()))
      .toThrow(/supported only inside GitHub Actions runs/);
  });

  it('uses the self-hosted gate for the explicit primary profile', () => {
    const selfHostedEligibility = jest.spyOn(hostEligibility, 'assertSelfHostedRunnerEligibility')
      .mockImplementation(() => undefined);
    const environment = jest.replaceProperty(process, 'env', { ...process.env });
    try {
      delete process.env.DOCKER_CONTEXT;
      expect(() => assertCloudHypervisorRuntimeCompatibility(config({
        awfDockerHost: 'unix:///run/docker.sock',
        cloudHypervisor: { ...config().cloudHypervisor!, selfHosted: true },
      }))).not.toThrow();
      expect(selfHostedEligibility).toHaveBeenCalledTimes(1);
      expect(eligibilitySpy).not.toHaveBeenCalled();
    } finally {
      environment.restore();
      selfHostedEligibility.mockRestore();
    }
  });

  it('does not open the self-hosted profile to enclaves or unattested artifacts', () => {
    const enclave = acceptanceConfig('v0.23.1');
    expect(() => assertCloudHypervisorRuntimeCompatibility({
      ...enclave,
      cloudHypervisor: { ...enclave.cloudHypervisor!, selfHosted: true },
    })).toThrow(/without enclaves/);
    expect(() => assertCloudHypervisorRuntimeCompatibility(config({
      cloudHypervisor: { ...config().cloudHypervisor!, selfHosted: true, developmentAllowUnattestedArtifacts: true },
    }))).toThrow(/requires attested release artifacts/);
  });

  it('selects the self-hosted profile automatically only for a primary agent on a self-hosted runner', () => {
    const selfHosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted' };
    const primary = config();
    expect(applyDetectedSelfHostedCloudHypervisorProfile(primary, selfHosted)).toBe(true);
    expect(primary.cloudHypervisor?.selfHosted).toBe(true);
    for (const [candidate, env] of [
      [config(), { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' }],
      [config(), { RUNNER_ENVIRONMENT: 'self-hosted' }],
      [acceptanceConfig('v0.23.1'), selfHosted],
      [config({ containerRuntime: undefined }), selfHosted],
    ] as const) {
      expect(applyDetectedSelfHostedCloudHypervisorProfile(candidate, env)).toBe(false);
      expect(candidate.cloudHypervisor?.selfHosted).toBeUndefined();
    }
  });

  it('validates artifact configuration before runner eligibility', () => {
    eligibilitySpy.mockImplementation(() => {
      throw new Error('Cloud Hypervisor is supported only inside GitHub Actions runs');
    });
    expect(() => assertCloudHypervisorRuntimeCompatibility(config({
      cloudHypervisor: {
        ...config().cloudHypervisor!,
        artifactManifestPath: undefined,
      },
    }))).toThrow(/requires an artifact manifest/);
    expect(() => assertCloudHypervisorRuntimeCompatibility(config({
      cloudHypervisor: {
        ...config().cloudHypervisor!,
        sha256: { cloudHypervisor: digest },
      },
    }))).toThrow(/Caller-supplied Cloud Hypervisor SHA-256 values/);
    expect(eligibilitySpy).not.toHaveBeenCalled();
  });

  it.each([
    [{ cloudHypervisor: { ...config().cloudHypervisor!, previewEnabled: false } }, /explicit --cloud-hypervisor-preview/],
    [{ networkIsolation: false }, /strict --network-isolation/],
    [{ legacySecurity: true }, /strict --network-isolation/],
    [{ enableApiProxy: false }, /API proxy credential isolation/],
    [{
      cloudHypervisor: {
        ...config().cloudHypervisor!,
        supervisorPath: undefined,
      },
    }, /explicit kernel, rootfs, and guest supervisor/],
    [{
      cloudHypervisor: {
        ...config().cloudHypervisor!,
        artifactManifestBundlePath: undefined,
      },
    }, /requires an artifact manifest/],
    [{
      cloudHypervisor: {
        ...config().cloudHypervisor!,
        artifactReleaseTag: undefined,
      },
    }, /requires an artifact manifest/],
  ] as const)('rejects incomplete runtime configuration %#', (overrides, error) => {
    expect(() => assertCloudHypervisorRuntimeCompatibility(
      config(overrides as Partial<WrapperConfig>),
    )).toThrow(error);
  });

  it('allows legacy hashes only with both explicit development opt-ins', () => {
    const legacy = config({
      cloudHypervisor: {
        ...config().cloudHypervisor!,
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
      },
    });
    expect(() => assertCloudHypervisorRuntimeCompatibility(legacy))
      .toThrow(/AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS=1/);
    process.env.AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS = '1';
    expect(() => assertCloudHypervisorRuntimeCompatibility(legacy)).not.toThrow();
    delete process.env.AWF_CLOUD_HYPERVISOR_DEVELOPMENT_ALLOW_UNATTESTED_ARTIFACTS;
  });

  it('fails closed on a mistyped mount policy', () => {
    expect(() => assertCloudHypervisorRuntimeCompatibility(config({
      cloudHypervisor: {
        ...config().cloudHypervisor!,
        mountPolicy: 'automatic' as 'workspace-only',
      },
    }))).toThrow(
      'Cloud Hypervisor mount policy must be "workspace-only" or "workspace-and-tool-cache"',
    );
  });

  it.each([
    [{ networkIsolation: false }, /cannot disable --network-isolation/],
    [{ enableDind: true }, /Docker-in-Docker/],
    [{ dockerHostPathPrefix: '/host' }, /split filesystems/],
    [{ runnerTopology: 'arc-dind' }, /split filesystems/],
    [{ enableHostAccess: true }, /host access/],
    [{ allowHostPorts: ['8080'] }, /host access/],
    [{ allowHostServicePorts: ['5432'] }, /host access/],
    [{ volumeMounts: ['/tmp:/tmp'] }, /additional host volume mounts/],
    [{ difcProxyHost: 'proxy:443' }, /DIFC proxies/],
    [{ enclaves: normalizeEnclavesConfig([{
      script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
    }], { primaryRuntime: 'cloud-hypervisor' }) }, /real end-to-end isolation acceptance/],
    [{ dnsOverHttps: 'https://dns.example/dns-query' }, /DNS-over-HTTPS/],
    [{ tty: true }, /does not support --tty/],
    [{ awfDockerHost: 'tcp://localhost:2375' }, /local Unix-socket Docker daemon/],
  ] as const)('rejects unsupported preview policy %#', (overrides, error) => {
    expect(() => assertCloudHypervisorPreSecurityCompatibility(
      config(overrides as Partial<WrapperConfig>),
    )).toThrow(error);
  });

  it('keeps the generic enclave admission error in release builds', () => {
    let error: (Error & { code?: string }) | undefined;
    try {
      assertCloudHypervisorPreSecurityCompatibility(config({
        enclaves: normalizeEnclavesConfig([{
          script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
        }], { primaryRuntime: 'cloud-hypervisor' }),
      }));
    } catch (caught) {
      error = caught as Error & { code?: string };
    }

    expect(error).toBeDefined();
    expect(error?.message).toContain('real end-to-end isolation acceptance');
    expect(error?.code).toBeUndefined();
  });

  function expectEnclaveAcceptance(acceptance: WrapperConfig, refEnv: Record<string, string>) {
    const env = {
      GITHUB_ACTIONS: 'true',
      GITHUB_REPOSITORY: 'github/gh-aw-firewall',
      GITHUB_EVENT_NAME: 'workflow_dispatch',
      ...refEnv,
    };
    const keys = Object.keys(env);
    const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));

    try {
      Object.assign(process.env, env);
      expect(validateEnclavesConfig(acceptance)).toEqual([]);
      expect(() => assertCloudHypervisorPreSecurityCompatibility(acceptance)).not.toThrow();
      expect(() => assertCloudHypervisorRuntimeCompatibility(acceptance)).not.toThrow();
    } finally {
      for (const key of keys) {
        const value = previous[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }

  it('admits only the published manual static-script acceptance workflow', () => {
    expectEnclaveAcceptance(acceptanceConfig('v0.28.51'), {
      GITHUB_WORKFLOW_REF:
        'github/gh-aw-firewall/.github/workflows/smoke-enclave-cloud-hypervisor.lock.yml@refs/tags/v0.28.51',
      GITHUB_REF: 'refs/tags/v0.28.51',
      GITHUB_REF_TYPE: 'tag',
      GITHUB_REF_NAME: 'v0.28.51',
    });
  });

  it('admits the published manual static-script acceptance workflow running on main', () => {
    expectEnclaveAcceptance(acceptanceConfig('v0.28.52'), {
      GITHUB_WORKFLOW_REF:
        'github/gh-aw-firewall/.github/workflows/smoke-enclave-cloud-hypervisor.lock.yml@refs/heads/main',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REF_TYPE: 'branch',
      GITHUB_REF_NAME: 'main',
      GITHUB_SHA: '0123456789abcdef0123456789abcdef01234567',
      GITHUB_WORKFLOW_SHA: '0123456789abcdef0123456789abcdef01234567',
    });
  });

  it('accepts a local Unix Docker socket', () => {
    expect(() => assertCloudHypervisorPreSecurityCompatibility(config({
      awfDockerHost: 'unix:///var/run/docker.sock',
    }))).not.toThrow();
  });

  it('rejects Cloud Hypervisor options paired with another --container-runtime', () => {
    const invalid = config({ containerRuntime: 'gvisor' });
    expect(() => assertCloudHypervisorSelection(invalid)).toThrow(
      /require either --container-runtime cloud-hypervisor or an enclaves\[\]\.runtime/,
    );
  });

  it('rejects cloudHypervisor options with no --container-runtime selected at all', () => {
    const invalid = config({ containerRuntime: undefined });
    expect(() => assertCloudHypervisorSelection(invalid)).toThrow(
      /require either --container-runtime cloud-hypervisor or an enclaves\[\]\.runtime/,
    );
  });
});
