import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import execa from 'execa';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import type { WrapperConfig } from '../types';
import {
  enclaveManagerTestHelpers,
  isEnclaveAgentEnabled,
  isEnclaveScriptEnabled,
  prepareEnclaves,
  teardownEnclaves,
} from './manager';
import { releaseSeedPermissions, type GitRunner } from './staging';
import { resolveEnclavePaths } from './paths';
import { getEnclaveStartupProgress, initializeEnclaveStartupProgress } from './startup-progress';
import * as cloudHypervisorLifecycle from './cloud-hypervisor-lifecycle';
import * as dockerLifecycle from './docker-lifecycle';

import { typedDynamicEnclavePolicyFixture } from './dynamic-policy.test-utils';
import * as runtimePreflight from './runtime-preflight';
import { ENCLAVE_DEBUG_ARTIFACT_ROOT } from './public-debug';
import { assertEnclaveStartupChecklistComplete } from './startup-progress';
import { releaseTag } from '../cloud-hypervisor/artifact-compatibility.json';
import * as vmPreflight from '../cloud-hypervisor/preflight';
import { makeCloudHypervisorPreviewConfig } from '../cloud-hypervisor/test-fixtures.test-utils';

const gitRunner: GitRunner = async (args) => {
  if (args.includes('clone')) {
    const destination = args[args.length - 1];
    fs.mkdirSync(path.join(destination, '.git'), { recursive: true });
    fs.writeFileSync(path.join(destination, '.git', 'config'), '[core]\n');
    fs.writeFileSync(path.join(destination, 'README.md'), 'private\n');
    return { stdout: '' };
  }
  if (args[0] === 'rev-parse') return { stdout: 'a'.repeat(40) };
  return { stdout: '' };
};

jest.mock('execa', () => ({ __esModule: true, default: Object.assign(jest.fn(), { sync: jest.fn() }) }));
jest.mock('./docker-lifecycle', () => ({
  ...jest.requireActual('./docker-lifecycle'),
  assertDockerEnclaveHostPrerequisites: jest.fn(),
  startDockerEnclaveLifecycle: jest.fn(),
  assertDockerEnclaveLifecycleReady: jest.fn(),
  stopDockerEnclaveLifecycle: jest.fn(),
}));
jest.mock('./paths', () => {
  const actual = jest.requireActual('./paths');
  return {
    ...actual,
    resolveEnclavePaths: (workDir: string) => ({
      ...actual.resolveEnclavePaths(workDir, path.dirname(workDir)),
      hostExecutorJournalDir: `${workDir}-host-recovery`,
    }),
  };
});
const mockExeca = execa as unknown as jest.Mock;

function enclaveEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    GH_TOKEN: 'secret',
    GITHUB_WORKSPACE: path.join(process.cwd(), '.enclave-test-workspace'),
    AWF_ENCLAVE_MCP_CAPABILITY: 'a'.repeat(64),
    AWF_ENCLAVE_MCP_GATEWAY_IDENTITY: 'test-run-identity',
    AWF_ENCLAVE_MCP_GATEWAY_CONTAINER: 'awmg-mcpg',
    AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT: 'http://127.0.0.1:8080/mcp/awf-enclave',
    MCP_GATEWAY_API_KEY: 'g'.repeat(48),
    ...overrides,
  };
}

function githubEnclaveEnv(_workDir: string, overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return enclaveEnv({
    AWF_ENCLAVE_GITHUB_MCP_AGENT_ID: 'enclaveAgentId0123456789abcdef012345',
    ...overrides,
  });
}

const repository = { repo: 'octo/private', sensitivity: 'internal' as const };

type EnclaveEntries = NonNullable<Parameters<typeof normalizeEnclavesConfig>[0]>;

const scriptEntries: EnclaveEntries = [{ script: {}, repos: [repository] }];

function config(workDir: string, entries: EnclaveEntries = scriptEntries): WrapperConfig {
  return {
    workDir,
    networkIsolation: true,
    topologyAttach: ['awmg-mcpg'],
    enclaves: normalizeEnclavesConfig(entries),
  } as WrapperConfig;
}

function cloudHypervisorPrimaryConfig(workDir: string): WrapperConfig {
  return {
    ...config(workDir, [{
      script: {}, runtime: 'cloud-hypervisor',
      repos: [{ repo: 'github/gh-aw-firewall', sensitivity: 'public' }],
      maxInvocations: 1,
    }]),
    containerRuntime: 'cloud-hypervisor',
    cloudHypervisor: { previewEnabled: true, artifactReleaseTag: 'v0.28.54' },
  } as WrapperConfig;
}

function enableCloudHypervisorAcceptanceContext(
  workflowPath = 'github/gh-aw-firewall/.github/workflows/smoke-enclave-cloud-hypervisor.lock.yml',
  tag = 'v0.28.54',
): () => void {
  const original = process.env;
  process.env = {
    ...original,
    GITHUB_ACTIONS: 'true',
    GITHUB_REPOSITORY: 'github/gh-aw-firewall',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_WORKFLOW_REF: `${workflowPath}@refs/tags/${tag}`,
    GITHUB_REF: `refs/tags/${tag}`,
    GITHUB_REF_TYPE: 'tag',
    GITHUB_REF_NAME: tag,
    GITHUB_SHA: 'a'.repeat(40),
    GITHUB_WORKFLOW_SHA: 'a'.repeat(40),
    AWF_ACCEPTANCE_COMMIT: 'b'.repeat(40),
  };
  return () => {
    process.env = original;
  };
}

function cloudHypervisorConformanceConfig(
  workDir: string,
  role: 'script' | 'agent' | 'both' = 'script',
): WrapperConfig {
  const repos = [{ repo: 'github/gh-aw-firewall', sensitivity: 'public' as const }];
  const entries: EnclaveEntries = [];
  if (role !== 'agent') entries.push({
    script: { maxScriptBytes: 16_384 },
    runtime: 'cloud-hypervisor',
    timeout: 120,
    maxInvocations: 8,
    repos,
  });
  if (role !== 'script') entries.push({
    agent: { model: 'gpt-4.1', engine: 'copilot', profile: 'openai',
      maxTaskBytes: 4096 },
    runtime: 'cloud-hypervisor',
    timeout: 360,
    maxInvocations: 3,
    repos,
  });
  return {
    ...agentConfig(workDir, entries),
    containerRuntime: 'cloud-hypervisor',
    imageTag: releaseTag,
    cloudHypervisor: { previewEnabled: true, artifactReleaseTag: releaseTag },
    enclaves: normalizeEnclavesConfig(entries, { primaryRuntime: 'cloud-hypervisor' }),
  } as WrapperConfig;
}

async function withCloudHypervisorConformanceContext(operation: () => Promise<void>): Promise<void> {
  const restore = enableCloudHypervisorAcceptanceContext(
    'github/gh-aw-firewall/.github/workflows/test-cloud-hypervisor-enclaves.yml',
    releaseTag,
  );
  try {
    await operation();
  } finally {
    restore();
  }
}

/** A configuration whose agent executor has a routed API-proxy model target. */
function agentConfig(
  workDir: string,
  entries: EnclaveEntries = scriptEntries,
): WrapperConfig {
  return {
    ...config(workDir, entries),
    enableApiProxy: true,
    copilotGithubToken: 'copilot-token',
  } as WrapperConfig;
}

/**
 * Runs staging but tolerates a sandboxed host that cannot create the private
 * `/var/tmp` root. Every other failure still fails the test, and the ordering
 * assertions below run either way because runtime proofs precede staging.
 */
async function prepareToleratingPrivateRootIo(
  wrapperConfig: WrapperConfig,
  deps: Parameters<typeof prepareEnclaves>[1],
): Promise<void> {
  try {
    await prepareEnclaves(wrapperConfig, deps);
  } catch (error) {
    if (!/EPERM|EACCES/.test(String(error))) throw error;
  }
}

describe('prepareEnclaves fail-closed preflight', () => {
  let workDir: string;

  it('fails server VM preflight without staging seeds or retrying with a shared kernel', async () => {
    const image = `ghcr.io/example/service@sha256:${'b'.repeat(64)}`;
    const wrapper = config(workDir, [{ server: { image, port: 3000, healthcheck: '/health' } }]);
    wrapper.containerRuntime = 'cloud-hypervisor';
    wrapper.cloudHypervisor = makeCloudHypervisorPreviewConfig();
    const preflight = jest.spyOn(vmPreflight, 'runCloudHypervisorPreflight')
      .mockRejectedValueOnce(new Error('/dev/kvm unavailable'));
    const previousDockerHost = process.env.DOCKER_HOST;
    const previousDockerContext = process.env.DOCKER_CONTEXT;
    process.env.DOCKER_HOST = 'unix:///var/run/docker.sock';
    delete process.env.DOCKER_CONTEXT;
    const clone = jest.fn();
    try {
      await expect(prepareEnclaves(wrapper, {
        env: enclaveEnv({ GH_TOKEN: undefined }),
        assertCloudHypervisorPrimaryPreflight: async () => undefined,
        gitRunner: clone,
      })).rejects.toThrow('/dev/kvm unavailable');
      expect(preflight).toHaveBeenCalledWith(
        wrapper.cloudHypervisor,
        expect.objectContaining({ onArtifactSnapshotDirectoryCreated: expect.any(Function) }),
      );
      expect(clone).not.toHaveBeenCalled();
      expect(mockExeca).not.toHaveBeenCalled();
      expect(dockerLifecycle.startDockerEnclaveLifecycle).not.toHaveBeenCalled();
      expect(fs.existsSync(resolveEnclavePaths(workDir).seedMapPath)).toBe(false);
    } finally {
      preflight.mockRestore();
      if (previousDockerHost === undefined) delete process.env.DOCKER_HOST;
      else process.env.DOCKER_HOST = previousDockerHost;
      if (previousDockerContext === undefined) delete process.env.DOCKER_CONTEXT;
      else process.env.DOCKER_CONTEXT = previousDockerContext;
    }
  });

  beforeEach(() => {
    mockExeca.mockReset();
    mockExeca.mockResolvedValue({ exitCode: 0, stdout: '' });
    jest.mocked(dockerLifecycle.startDockerEnclaveLifecycle).mockReset();
    jest.mocked(dockerLifecycle.assertDockerEnclaveLifecycleReady).mockReset();
    jest.mocked(dockerLifecycle.stopDockerEnclaveLifecycle).mockReset();
    workDir = fs.mkdtempSync(path.join(process.cwd(), '.awf-enclave-manager-'));
  });

  afterEach(() => {
    const paths = resolveEnclavePaths(workDir);
    releaseSeedPermissions(paths.seedsDir);
    fs.rmSync(paths.root, { recursive: true, force: true });
    fs.rmSync(paths.ingressRoot, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
    enclaveManagerTestHelpers.neverLaunchedStaging.delete(paths.root);
  });

  it('does not prepare or consume handoffs when enclaves are disabled', async () => {
    const wrapperConfig = { workDir } as WrapperConfig;
    const env = enclaveEnv({ AWF_ENCLAVE_GITHUB_EXECUTOR_CAPABILITY: 'unused' });
    const runtime = jest.fn();
    await prepareEnclaves(wrapperConfig, {
      env, assertPrimaryAvailable: runtime, assertScriptRuntimeAvailable: runtime,
    });
    expect(env.AWF_ENCLAVE_GITHUB_EXECUTOR_CAPABILITY).toBe('unused');
    expect(runtime).not.toHaveBeenCalled();
    expect(getEnclaveStartupProgress(wrapperConfig)).toBeUndefined();
    expect(fs.existsSync(resolveEnclavePaths(workDir).root)).toBe(false);
  });

  it('preserves phase order and transfers staging ownership only when Docker launches', async () => {
    const wrapperConfig = agentConfig(workDir, [
      { script: {}, repos: [repository] },
      { agent: { model: 'gpt-test' }, repos: [repository] },
    ]);
    const paths = resolveEnclavePaths(workDir);
    const env = enclaveEnv({
      AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY: 'd'.repeat(64),
    });
    const stages: string[] = [];
    initializeEnclaveStartupProgress(wrapperConfig, ({ stage }) => {
      if (stages[stages.length - 1] !== stage) stages.push(stage);
    });
    const events: string[] = [];
    const preflight = (phase: string) => {
      events.push(phase);
      expect(fs.existsSync(paths.root)).toBe(false);
      expect(env.AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY).toBeUndefined();
    };
    const clone = jest.fn<ReturnType<GitRunner>, Parameters<GitRunner>>(async (args, options) => {
      expect(events).toEqual(['host', 'primary', 'script', 'agent']);
      expect(enclaveManagerTestHelpers.neverLaunchedStaging.get(paths.root)?.runId)
        .toBe(fs.readFileSync(paths.runIdPath, 'utf8').trim());
      return gitRunner(args, options);
    });
    jest.mocked(dockerLifecycle.startDockerEnclaveLifecycle).mockImplementationOnce(async (_config, _env, onLaunch) => {
      expect(clone).toHaveBeenCalled();
      expect(fs.existsSync(paths.seedMapPath)).toBe(true);
      expect(fs.existsSync(paths.capabilityPath)).toBe(true);
      expect(enclaveManagerTestHelpers.neverLaunchedStaging.has(paths.root)).toBe(true);
      onLaunch?.();
      expect(enclaveManagerTestHelpers.neverLaunchedStaging.has(paths.root)).toBe(false);
    });
    await prepareEnclaves(wrapperConfig, {
      env,
      gitRunner: clone,
      assertDockerHostPrerequisites: () => preflight('host'),
      assertPrimaryAvailable: async () => preflight('primary'),
      assertScriptRuntimeAvailable: async () => preflight('script'),
      assertAgentRuntimeAvailable: async () => preflight('agent'),
    });
    expect(stages).toEqual([
      'host-bootstrap', 'configuration', 'host-preflight', 'runtime-preflight', 'seed-staging', 'host-service',
    ]);
    await teardownEnclaves(wrapperConfig);
    expect(fs.existsSync(paths.root)).toBe(false);
    expect(enclaveManagerTestHelpers.neverLaunchedStaging.has(paths.root)).toBe(false);
  });

  it.each(['primary', 'script', 'agent'] as const)(
    'does not create private state or launch services if the %s runtime preflight fails', async (phase) => {
      const wrapperConfig = agentConfig(workDir, [
        { script: {}, repos: [repository] },
        { agent: { model: 'gpt-test' }, repos: [repository] },
      ]);
      const clone = jest.fn();
      const preflight = async (runtime: string) => {
        if (phase === runtime) throw new Error(`${runtime} unavailable`);
      };
      await expect(prepareEnclaves(wrapperConfig, {
        env: enclaveEnv(),
        gitRunner: clone,
        assertPrimaryAvailable: () => preflight('primary'),
        assertScriptRuntimeAvailable: () => preflight('script'),
        assertAgentRuntimeAvailable: () => preflight('agent'),
      })).rejects.toThrow(`${phase} unavailable`);
      const paths = resolveEnclavePaths(workDir);
      expect(clone).not.toHaveBeenCalled();
      expect(fs.existsSync(paths.root)).toBe(false);
      expect(enclaveManagerTestHelpers.neverLaunchedStaging.has(paths.root)).toBe(false);
      expect(dockerLifecycle.startDockerEnclaveLifecycle).not.toHaveBeenCalled();
    },
  );

  it('rejects a network Docker daemon before staging', async () => {
    await expect(prepareEnclaves(config(workDir), {
      env: enclaveEnv({ DOCKER_HOST: 'tcp://daemon:2375' }),
      assertPrimaryAvailable: jest.fn(),
      assertScriptRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/Unix-socket Docker host/);
  });

  it('takes custody of invalid VM GitHub capability before child processes or staging', async () => {
    const wrapper = config(workDir, [{
      agent: { model: 'trusted', github: { cli: 'issues-read-v1' } },
      runtime: 'cloud-hypervisor', repos: [repository],
    }]);
    const env = githubEnclaveEnv(workDir, { AWF_ENCLAVE_GITHUB_EXECUTOR_CAPABILITY: 'invalid' });
    const clone = jest.fn();
    const runtime = jest.fn();
    await expect(prepareEnclaves(wrapper, {
      env, gitRunner: clone, assertPrimaryAvailable: runtime, assertAgentRuntimeAvailable: runtime,
    })).rejects.toThrow(/compiler-scoped executor capability/);
    expect(env.AWF_ENCLAVE_GITHUB_EXECUTOR_CAPABILITY).toBeUndefined();
    expect(mockExeca).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalled();
    expect(runtime).not.toHaveBeenCalled();
    expect(fs.existsSync(resolveEnclavePaths(workDir).root)).toBe(false);
  });

  it('discards unused scoped GitHub capability even on non-VM runs', async () => {
    const env = enclaveEnv({
      GH_TOKEN: undefined, GITHUB_TOKEN: undefined, AWF_ENCLAVE_GITHUB_EXECUTOR_CAPABILITY: 'unused',
    });
    await expect(prepareEnclaves(config(workDir), { env })).rejects.toThrow(/staging credential/);
    expect(env.AWF_ENCLAVE_GITHUB_EXECUTOR_CAPABILITY).toBeUndefined();
    expect(mockExeca).not.toHaveBeenCalled();
  });

  it('rejects Docker host prerequisites before cloning or creating private staging', async () => {
    const clone = jest.fn();
    const check = jest.fn(() => { throw new Error('Docker enclaves require CAP_SYS_ADMIN'); });
    await expect(prepareEnclaves(config(workDir), {
      env: enclaveEnv(),
      gitRunner: clone,
      assertDockerHostPrerequisites: check,
    })).rejects.toThrow(/CAP_SYS_ADMIN/);
    expect(check).toHaveBeenCalledWith(expect.objectContaining({ workDir }), expect.any(Object));
    expect(clone).not.toHaveBeenCalled();
    expect(fs.existsSync(resolveEnclavePaths(workDir).root)).toBe(false);
  });

  it.each([false, true])('cleans never-launched staging after a clone fails with keepContainers=%s', async (keepContainers) => {
    const wrapperConfig = config(workDir);
    wrapperConfig.keepContainers = keepContainers;
    const gitRunner: GitRunner = async () => { throw new Error('fixture clone failure'); };
    await expect(prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      gitRunner,
      assertDockerHostPrerequisites: jest.fn(),
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertScriptRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    })).rejects.toThrow(/fixture clone failure/);
    const paths = resolveEnclavePaths(workDir);
    expect(fs.existsSync(paths.root)).toBe(true);
    expect(enclaveManagerTestHelpers.neverLaunchedStaging.get(paths.root)?.runId)
      .toBe(fs.readFileSync(paths.runIdPath, 'utf8').trim());
    await teardownEnclaves(wrapperConfig);
    expect(fs.existsSync(paths.root)).toBe(false);
    expect(enclaveManagerTestHelpers.neverLaunchedStaging.has(paths.root)).toBe(false);
  });

  it('preserves never-launched private state when its run identity changes before teardown', async () => {
    const wrapperConfig = config(workDir);
    await expect(prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      gitRunner: async () => { throw new Error('fixture clone failure'); },
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertScriptRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    })).rejects.toThrow('fixture clone failure');
    const paths = resolveEnclavePaths(workDir);
    const staging = enclaveManagerTestHelpers.neverLaunchedStaging.get(paths.root);
    fs.writeFileSync(paths.runIdPath, `${'f'.repeat(32)}\n`);
    await expect(teardownEnclaves(wrapperConfig)).rejects.toThrow(
      'Never-launched enclave staging identity changed; private state is preserved',
    );
    expect(fs.existsSync(paths.root)).toBe(true);
    expect(enclaveManagerTestHelpers.neverLaunchedStaging.get(paths.root)).toBe(staging);
    const [, canRemoveNeverLaunched] = jest.mocked(dockerLifecycle.stopDockerEnclaveLifecycle).mock.calls[0];
    expect(canRemoveNeverLaunched?.()).toBe(false);
  });

  it.each(['script', 'agent', 'both'] as const)('fails %s closed on missing hard-bounded storage before probes, seeds, or host effects', role => withCloudHypervisorConformanceContext(async () => {
    const wrapperConfig = cloudHypervisorConformanceConfig(workDir, role);
    const primary = jest.fn();
    const executor = jest.fn();
    const clone = jest.fn();
    await expect(prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      assertPrimaryAvailable: primary,
      assertScriptRuntimeAvailable: executor,
      assertAgentRuntimeAvailable: executor,
      gitRunner: clone,
    })).rejects.toThrow(/hard-bounded writable-storage provider.*9394/);
    expect(primary).not.toHaveBeenCalled();
    expect(executor).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalled();
    expect(fs.existsSync(resolveEnclavePaths(workDir).root)).toBe(false);
    expect(fs.existsSync(resolveEnclavePaths(workDir).hostExecutorDir)).toBe(false);
  }));

  it('rejects unavailable trusted storage before runtime probes or private state effects', () => withCloudHypervisorConformanceContext(async () => {
    const wrapperConfig = cloudHypervisorConformanceConfig(workDir);
    const primary = jest.fn();
    const clone = jest.fn();
    const prepareRun = jest.fn();
    await expect(prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      assertPrimaryAvailable: primary,
      gitRunner: clone,
      cloudHypervisorStorageProvider: {
        assertAvailable: jest.fn().mockRejectedValue(new Error('aggregate storage enforcement unavailable')),
        prepareRun,
      },
    })).rejects.toThrow('aggregate storage enforcement unavailable');
    expect(primary).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalled();
    expect(prepareRun).not.toHaveBeenCalled();
    expect(fs.existsSync(resolveEnclavePaths(workDir).root)).toBe(false);
    expect(fs.existsSync(resolveEnclavePaths(workDir).hostExecutorDir)).toBe(false);
  }));

  it.each(['journal', 'invocations', 'storage', 'debug'] as const)(
    'rejects primary-agent mounts exposing trusted %s paths before effects', resource => withCloudHypervisorConformanceContext(async () => {
    const wrapperConfig = cloudHypervisorConformanceConfig(workDir);
    const paths = resolveEnclavePaths(workDir);
    const root = resource === 'journal' ? paths.hostExecutorJournalDir :
      resource === 'invocations' ? path.join(path.dirname(paths.hostExecutorJournalDir), 'host-invocations') :
        resource === 'storage' ? '/run/awf-cloud-hypervisor/enclave-storage' :
          ENCLAVE_DEBUG_ARTIFACT_ROOT;
    wrapperConfig.volumeMounts = [`${root}:/exposed-recovery:rw`];
    const primary = jest.fn();
    const clone = jest.fn();
    const available = jest.fn();
    const prepareRun = jest.fn();
    await expect(prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      assertPrimaryAvailable: primary,
      gitRunner: clone,
      cloudHypervisorStorageProvider: { assertAvailable: available, prepareRun },
    })).rejects.toThrow(/Cloud Hypervisor enclave.*custom volume/);
    expect(getEnclaveStartupProgress(wrapperConfig)).toMatchObject({
      stage: 'host-preflight', readiness: 'not-attempted', code: 'none', attempts: 0,
      hostPreflight: {
        scope: 'host-isolation', checks: expect.arrayContaining([{
          id: resource === 'journal' ? 'journal-isolation' :
            resource === 'invocations' ? 'invocation-isolation' :
              resource === 'storage' ? 'allocation-isolation' : 'debug-artifact-isolation',
          result: 'failed', reason: 'private-root-overlap',
        }]),
      },
    });
    if (resource === 'debug') {
      expect(() => assertEnclaveStartupChecklistComplete(wrapperConfig)).toThrow(/primary agent will not start/);
    }
    expect(primary).not.toHaveBeenCalled();
    expect(clone).not.toHaveBeenCalled();
    expect(available).not.toHaveBeenCalled();
    expect(prepareRun).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.root)).toBe(false);
  }));

  it('requires the compiler topology handoff before staging', async () => {
    const wrapperConfig = config(workDir);
    wrapperConfig.networkIsolation = false;
    wrapperConfig.topologyAttach = [];
    await expect(prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      assertPrimaryAvailable: jest.fn(),
      assertScriptRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/require networkIsolation/);
  });

  it('rejects a gateway container omitted from topologyAttach', async () => {
    const wrapperConfig = config(workDir);
    wrapperConfig.topologyAttach = ['another-peer'];
    await expect(prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      assertPrimaryAvailable: jest.fn(),
      assertScriptRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/topologyAttach to include/);
  });

  it('proves both executor runtimes before staging when both are enabled', async () => {
    const assertScriptRuntimeAvailable = jest.fn().mockResolvedValue(undefined);
    const assertAgentRuntimeAvailable = jest.fn().mockResolvedValue(undefined);
    await prepareToleratingPrivateRootIo(agentConfig(workDir, [
      { script: {}, repos: [repository] },
      { agent: { model: 'gpt-test' }, repos: [repository] },
    ]), {
      env: enclaveEnv(),
      gitRunner,
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertScriptRuntimeAvailable,
      assertAgentRuntimeAvailable,
    });

    expect(assertScriptRuntimeAvailable).toHaveBeenCalledTimes(1);
    expect(assertAgentRuntimeAvailable).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, runtime: 'docker', model: 'gpt-test' }),
    );
  });

  it('uses the default runtime proofs for enabled executors', async () => {
    const scriptProof = jest.spyOn(runtimePreflight, 'assertScriptRuntimeAvailable')
      .mockResolvedValueOnce(undefined);
    const agentProof = jest.spyOn(runtimePreflight, 'assertAgentRuntimeAvailable')
      .mockResolvedValueOnce(undefined);
    const wrapperConfig = agentConfig(workDir, [
      { script: {}, repos: [repository] },
      { agent: { model: 'gpt-test' }, repos: [repository] },
    ]);
    try {
      await prepareToleratingPrivateRootIo(wrapperConfig, {
        env: enclaveEnv(),
        gitRunner,
        assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      });
      expect(scriptProof).toHaveBeenCalledTimes(1);
      expect(agentProof).toHaveBeenCalledTimes(1);
      expect(isEnclaveScriptEnabled(wrapperConfig)).toBe(true);
      expect(isEnclaveAgentEnabled(wrapperConfig)).toBe(true);
    } finally {
      scriptProof.mockRestore();
      agentProof.mockRestore();
    }
  });

  it('never probes a disabled executor runtime', async () => {
    const assertScriptRuntimeAvailable = jest.fn().mockResolvedValue(undefined);
    const assertAgentRuntimeAvailable = jest.fn().mockResolvedValue(undefined);
    await prepareToleratingPrivateRootIo(agentConfig(workDir, [
      { agent: { model: 'gpt-test' }, repos: [repository] },
    ]), {
      env: enclaveEnv(),
      gitRunner,
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertScriptRuntimeAvailable,
      assertAgentRuntimeAvailable,
    });
    expect(assertScriptRuntimeAvailable).not.toHaveBeenCalled();
    expect(assertAgentRuntimeAvailable).toHaveBeenCalledTimes(1);
  });

  it('requires Cloud Hypervisor primary preflight evidence before passing its required check', async () => {
    const restoreEnvironment = enableCloudHypervisorAcceptanceContext();
    const wrapperConfig = cloudHypervisorPrimaryConfig(workDir);
    const cloudHypervisorStorageProvider = {
      assertAvailable: jest.fn().mockResolvedValue(undefined),
      prepareRun: jest.fn(),
    };
    try {
      await expect(prepareEnclaves(wrapperConfig, {
        env: enclaveEnv(),
        cloudHypervisorStorageProvider,
      })).rejects.toThrow('Cloud Hypervisor primary runtime preflight evidence is unavailable');

      expect(getEnclaveStartupProgress(wrapperConfig)?.startupChecks).toMatchObject({
        ready: false,
        checks: { 'enclave-runtime/primary-runtime': ['failed', 'unknown'] },
      });
      expect(fs.existsSync(resolveEnclavePaths(workDir).seedMapPath)).toBe(false);
    } finally {
      restoreEnvironment();
    }
  });

  it('records passed evidence only after the current Cloud Hypervisor primary preflight succeeds', async () => {
    const restoreEnvironment = enableCloudHypervisorAcceptanceContext();
    const wrapperConfig = cloudHypervisorPrimaryConfig(workDir);
    const primaryPreflight = jest.fn(async (candidate: WrapperConfig) => {
      if (candidate !== wrapperConfig) throw new Error('mismatched runtime configuration');
    });
    const dockerOciProbe = jest.fn();
    const startLifecycle = jest.spyOn(
      cloudHypervisorLifecycle, 'startCloudHypervisorEnclaveLifecycle',
    ).mockResolvedValue(undefined);
    const lifecycleReady = jest.spyOn(
      cloudHypervisorLifecycle, 'assertCloudHypervisorEnclaveLifecycleReady',
    ).mockResolvedValue(undefined);
    try {
      await prepareEnclaves(wrapperConfig, {
        env: enclaveEnv(),
        gitRunner,
        cloudHypervisorStorageProvider: {
          assertAvailable: jest.fn().mockResolvedValue(undefined),
          prepareRun: jest.fn(),
        },
        assertCloudHypervisorPrimaryPreflight: primaryPreflight,
        assertPrimaryAvailable: dockerOciProbe,
      });

      expect(primaryPreflight).toHaveBeenCalledWith(wrapperConfig);
      expect(dockerOciProbe).not.toHaveBeenCalled();
      expect(lifecycleReady).toHaveBeenCalledWith(wrapperConfig);
      expect(startLifecycle).toHaveBeenCalledTimes(1);
      expect(getEnclaveStartupProgress(wrapperConfig)?.startupChecks).toMatchObject({
        ready: false,
        checks: {
          'enclave-runtime/primary-runtime': ['passed', 'none'],
          'enclave-runtime/script-runtime': ['passed', 'none'],
          'enclave-runtime/agent-runtime': ['not-required', 'none'],
        },
      });
    } finally {
      startLifecycle.mockRestore();
      lifecycleReady.mockRestore();
      restoreEnvironment();
    }
  });

  it('keeps failed or mismatched Cloud Hypervisor primary preflight evidence failed', async () => {
    const restoreEnvironment = enableCloudHypervisorAcceptanceContext();
    const wrapperConfig = cloudHypervisorPrimaryConfig(workDir);
    const cloudHypervisorStorageProvider = {
      assertAvailable: jest.fn().mockResolvedValue(undefined),
      prepareRun: jest.fn(),
    };
    try {
      await expect(prepareEnclaves(wrapperConfig, {
        env: enclaveEnv(),
        cloudHypervisorStorageProvider,
        assertCloudHypervisorPrimaryPreflight: jest.fn().mockRejectedValue(
          new Error('mismatched runtime configuration'),
        ),
      })).rejects.toThrow('mismatched runtime configuration');

      expect(getEnclaveStartupProgress(wrapperConfig)?.startupChecks).toMatchObject({
        ready: false,
        checks: { 'enclave-runtime/primary-runtime': ['failed', 'unknown'] },
      });
      expect(fs.existsSync(resolveEnclavePaths(workDir).seedMapPath)).toBe(false);
    } finally {
      restoreEnvironment();
    }
  });

  it('rejects the unproven sbx agent runtime before staging and never downgrades', async () => {
    const assertAgentRuntimeAvailable = jest.fn();
    await expect(prepareEnclaves(agentConfig(workDir, [
      { agent: { model: 'gpt-test' }, runtime: 'sbx', repos: [repository] },
    ]), {
      env: enclaveEnv(),
      assertPrimaryAvailable: jest.fn(),
      assertScriptRuntimeAvailable: jest.fn(),
      assertAgentRuntimeAvailable,
    })).rejects.toThrow(/agent.runtime "sbx" is not implemented/);
    expect(assertAgentRuntimeAvailable).not.toHaveBeenCalled();
  });

  it('rejects an agent executor without the mandatory API proxy', async () => {
    await expect(prepareEnclaves({
      ...agentConfig(workDir, [
        { agent: { model: 'gpt-test' }, repos: [repository] },
      ]),
      enableApiProxy: false,
    } as WrapperConfig, {
      env: enclaveEnv(),
      assertPrimaryAvailable: jest.fn(),
      assertAgentRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/agent executor requires the AWF API proxy/);
  });

  it.each([
    undefined,
    'a'.repeat(31),
    'bad identity with spaces',
  ])('rejects a malformed enclave GitHub MCP agent identity (%s)', async (agentId) => {
    await expect(prepareEnclaves(agentConfig(workDir, [{
      agent: {
        model: 'gpt-test',
        github: { cli: 'issues-read-v1' },
      },
      repos: [repository],
    }]), {
      env: githubEnclaveEnv(workDir, { AWF_ENCLAVE_GITHUB_MCP_AGENT_ID: agentId }),
      assertPrimaryAvailable: jest.fn(),
      assertAgentRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/AWF_ENCLAVE_GITHUB_MCP_AGENT_ID/);
  });

  it('rejects the unimplemented sbx script runtime before staging', async () => {
    await expect(prepareEnclaves(config(workDir, [
      { script: {}, runtime: 'sbx', repos: [repository] },
    ]), {
      env: enclaveEnv(),
      assertPrimaryAvailable: jest.fn(),
      assertScriptRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/runtime "sbx" is not implemented/);
  });

  it('requires a staging credential before runtime probes', async () => {
    const assertPrimaryAvailable = jest.fn();
    await expect(prepareEnclaves(config(workDir), {
      env: enclaveEnv({ GH_TOKEN: undefined }),
      assertPrimaryAvailable,
      assertScriptRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/staging credential/);
    expect(assertPrimaryAvailable).not.toHaveBeenCalled();
  });

  it('stages immutable seeds and a private MCP capability before Compose starts', async () => {
    jest.mocked(dockerLifecycle.startDockerEnclaveLifecycle).mockImplementationOnce(async (candidate) => {
      const staged = resolveEnclavePaths(candidate.workDir);
      expect(fs.existsSync(staged.seedMapPath)).toBe(true);
      expect(fs.readFileSync(staged.capabilityPath, 'utf8').trim()).toBe('a'.repeat(64));
      expect(fs.readFileSync(staged.runIdPath, 'utf8').trim()).toMatch(/^[0-9a-f]{32}$/);
    });
    await prepareEnclaves(config(workDir), {
      env: enclaveEnv(),
      gitRunner,
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertScriptRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    });
    const paths = resolveEnclavePaths(workDir);
    const seedMap = JSON.parse(fs.readFileSync(paths.seedMapPath, 'utf8'));
    expect(seedMap).toMatchObject({
      version: 2,
      runId: expect.stringMatching(/^[0-9a-f]{32}$/),
      seeds: [{
        repo: 'octo/private',
        seedId: expect.stringMatching(/^[0-9a-f]{32}$/),
        sensitivity: 'internal',
      }],
    });
    expect(fs.readFileSync(paths.capabilityPath, 'utf8').trim()).toBe('a'.repeat(64));
    expect(fs.statSync(paths.capabilityPath).mode & 0o777).toBe(0o600);
    expect(paths.root.startsWith(workDir)).toBe(false);
    expect(paths.ingressRoot.startsWith(workDir)).toBe(false);
    expect(dockerLifecycle.startDockerEnclaveLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ workDir }), expect.any(Object), expect.any(Function),
    );
    expect(jest.mocked(dockerLifecycle.startDockerEnclaveLifecycle).mock.invocationCallOrder[0])
      .toBeLessThan(jest.mocked(dockerLifecycle.assertDockerEnclaveLifecycleReady).mock.invocationCallOrder[0]);
  });

  it('stages the enclave GitHub MCP identity as a private mode-0600 file', async () => {
    const agentId = 'enclaveAgentId0123456789abcdef012345';
    await prepareEnclaves(agentConfig(workDir, [{
      agent: {
        model: 'gpt-test',
        github: { cli: 'issues-read-v1' },
      },
      repos: [repository],
    }]), {
      env: githubEnclaveEnv(workDir, { AWF_ENCLAVE_GITHUB_MCP_AGENT_ID: agentId }),
      gitRunner,
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertAgentRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    });

    const paths = resolveEnclavePaths(workDir);
    expect(fs.readFileSync(paths.githubAgentIdPath, 'utf8').trim()).toBe(agentId);
    expect(fs.statSync(paths.githubAgentIdPath).mode & 0o777).toBe(0o600);
    const seedRunId = JSON.parse(fs.readFileSync(paths.seedMapPath, 'utf8')).runId;
    expect(seedRunId).toMatch(/^[0-9a-f]{32}$/);
    expect(seedRunId).not.toBe(agentId);
  });

  it('fails before Compose when the staged Docker host service is not ready', async () => {
    jest.mocked(dockerLifecycle.assertDockerEnclaveLifecycleReady)
      .mockRejectedValueOnce(new Error('Docker host listener unavailable'));
    const wrapperConfig = config(workDir);
    await expect(prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      gitRunner,
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertScriptRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    })).rejects.toThrow('Docker host listener unavailable');
    expect(fs.existsSync(resolveEnclavePaths(workDir).seedMapPath)).toBe(true);
  });

  function dynamicOnlyConfig(dir: string): WrapperConfig {
    return agentConfig(dir, [{
      agent: { model: 'gpt-test' },
      dynamic: typedDynamicEnclavePolicyFixture(),
    }]);
  }

  it('refuses to prepare a dynamic entry, naming the missing delegation handoff', async () => {
    await expect(prepareEnclaves(dynamicOnlyConfig(workDir), {
      env: enclaveEnv({
        AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY: 'b'.repeat(64),
      }),
      assertPrimaryAvailable: jest.fn(),
      assertAgentRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_ENDPOINT/);
    // Refused before any staging: nothing is written and no runtime is probed.
    expect(fs.existsSync(resolveEnclavePaths(workDir).seedMapPath)).toBe(false);
  });

  it('takes custody of the delegation-control capability before anything can inherit it', async () => {
    const env = enclaveEnv({
      AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY: 'c'.repeat(64),
      AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_ENDPOINT: 'http://127.0.0.1:19001',
    });
    await expect(prepareEnclaves(dynamicOnlyConfig(workDir), {
      env,
      assertPrimaryAvailable: jest.fn(),
      assertAgentRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/Enclave configuration is invalid/);
    expect(env.AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY).toBeUndefined();
    expect(env.AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_ENDPOINT).toBeUndefined();
  });

  const DELEGATION_ENDPOINT =
    'http://127.0.0.1:8090/internal/awf-enclave-mcp-control/github-repository-delegation-v1';

  it('stages a dynamic-only run with no token, clone, seed catalog, or seed mount', async () => {
    const env = enclaveEnv({
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY: 'e'.repeat(64),
      AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_ENDPOINT: DELEGATION_ENDPOINT,
    });
    const clone = jest.fn(gitRunner);
    await prepareEnclaves(dynamicOnlyConfig(workDir), {
      env,
      gitRunner: clone,
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertAgentRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    });
    const paths = resolveEnclavePaths(workDir);
    expect(clone).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.seedMapPath)).toBe(false);
    expect(fs.readdirSync(paths.seedsDir)).toEqual([]);
    expect(fs.readFileSync(paths.runIdPath, 'utf8').trim()).toMatch(/^[0-9a-f]{32}$/);
    expect(env.AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY).toBeUndefined();
    expect(env.AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_ENDPOINT).toBeUndefined();
  });

  it('takes private custody of the delegation handoff with exclusive 0600 files', async () => {
    await prepareEnclaves(dynamicOnlyConfig(workDir), {
      env: enclaveEnv({
        GH_TOKEN: undefined,
        AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY: 'e'.repeat(64),
        AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_ENDPOINT: DELEGATION_ENDPOINT,
      }),
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertAgentRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    });
    const paths = resolveEnclavePaths(workDir);
    expect(fs.readFileSync(paths.delegationCapabilityPath, 'utf8').trim()).toBe('e'.repeat(64));
    expect(fs.readFileSync(paths.delegationEndpointPath, 'utf8').trim()).toBe(DELEGATION_ENDPOINT);
    for (const target of [paths.delegationCapabilityPath, paths.delegationEndpointPath]) {
      expect(fs.statSync(target).mode & 0o777).toBe(0o600);
    }
    expect(fs.statSync(paths.delegationChannelDir).mode & 0o777).toBe(0o700);
  });

  it('still requires a staging credential when a static catalog is declared', async () => {
    await expect(prepareEnclaves(agentConfig(workDir, [{
      agent: { model: 'gpt-test' },
      repos: [repository],
    }]), {
      env: enclaveEnv({ GH_TOKEN: undefined }),
      assertPrimaryAvailable: jest.fn(),
      assertAgentRuntimeAvailable: jest.fn(),
    })).rejects.toThrow(/staging credential in GH_TOKEN or GITHUB_TOKEN/);
  });

  it('strips the delegation-control capability even on a static-only run', async () => {
    const env = enclaveEnv({
      AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY: 'd'.repeat(64),
    });
    await prepareEnclaves(config(workDir), {
      env,
      gitRunner,
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertScriptRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    });
    expect(env.AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY).toBeUndefined();
  });

  it('drains the migrated host lifecycle without blindly removing labelled containers', async () => {
    const wrapperConfig = config(workDir);
    await prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      gitRunner,
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertScriptRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    });
    mockExeca
      .mockResolvedValueOnce({ exitCode: 0, stdout: 'a'.repeat(12) })
      .mockResolvedValueOnce({ exitCode: 0, stdout: '' });
    const paths = resolveEnclavePaths(workDir);
    await teardownEnclaves(wrapperConfig);
    expect(dockerLifecycle.stopDockerEnclaveLifecycle).toHaveBeenCalledWith(
      wrapperConfig, expect.any(Function),
    );
    expect(mockExeca).not.toHaveBeenCalled();
    expect(fs.existsSync(paths.root)).toBe(false);
    expect(fs.existsSync(paths.ingressRoot)).toBe(false);
  });

  it('preserves private state and fails loudly when trusted host cleanup fails', async () => {
    const wrapperConfig = config(workDir);
    await prepareEnclaves(wrapperConfig, {
      env: enclaveEnv(),
      gitRunner,
      assertPrimaryAvailable: jest.fn().mockResolvedValue(undefined),
      assertScriptRuntimeAvailable: jest.fn().mockResolvedValue(undefined),
    });
    jest.mocked(dockerLifecycle.stopDockerEnclaveLifecycle)
      .mockRejectedValueOnce(new Error('Docker host recovery is uncertain'));
    const paths = resolveEnclavePaths(workDir);
    await expect(teardownEnclaves(wrapperConfig)).rejects.toThrow(
      /Docker host recovery is uncertain/,
    );
    expect(fs.existsSync(paths.root)).toBe(true);
    expect(fs.existsSync(paths.ingressRoot)).toBe(true);
  });

  it('keeps both repaired private trees owner-only when deletion fails again', () => {
    const paths = resolveEnclavePaths(workDir);
    const roots = [paths.root, paths.ingressRoot];
    for (const root of roots) {
      fs.mkdirSync(path.join(root, 'nested'), { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(root, 'nested', 'data'), '', { mode: 0o400 });
      fs.chmodSync(path.join(root, 'nested'), 0o500);
    }

    const getuid = jest.spyOn(process, 'getuid').mockReturnValue(999);
    const getgid = jest.spyOn(process, 'getgid').mockReturnValue(998);
    const docker = execa.sync as unknown as jest.Mock;
    docker.mockImplementation((_file, args: string[]) => {
      // Apply the chmod to the fixture without changing its real ownership.
      const cwd = roots.find(root => args.includes(`${root}:/fix:rw`));
      if (!cwd) throw new Error('Unexpected repair mount');
      expect(args).toEqual(expect.arrayContaining(['TUID=999', 'TGID=998']));
      expect(args[args.length - 1]).toBe('chmod -R u+rwX,go-rwx /fix && chown -R "$TUID:$TGID" /fix');
      execFileSync('sh', ['-c', args[args.length - 1].split(' && ')[0].replace(/\/fix/g, '.')], {
        cwd,
      });
      return { exitCode: 0 };
    });
    const remove = jest.fn(() => {
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    });
    try {
      expect(() => enclaveManagerTestHelpers.removePrivateState(config(workDir), paths, { remove }))
        .toThrow('permission denied');
      expect(remove).toHaveBeenCalledTimes(2);
      expect(docker).toHaveBeenCalledTimes(2);
      for (const root of roots) {
        expect(fs.statSync(root).mode & 0o777).toBe(0o700);
        expect(fs.statSync(path.join(root, 'nested')).mode & 0o777).toBe(0o700);
        expect(fs.statSync(path.join(root, 'nested', 'data')).mode & 0o777).toBe(0o600);
      }
    } finally {
      getuid.mockRestore();
      getgid.mockRestore();
      docker.mockReset();
    }
  });

  it('uses the local enclave image and fails teardown when permission repair fails', async () => {
    const wrapperConfig = config(workDir);
    wrapperConfig.buildLocal = true;
    const paths = resolveEnclavePaths(workDir);
    fs.mkdirSync(paths.root, { recursive: true });
    fs.mkdirSync(paths.ingressRoot, { recursive: true });
    const remove = jest.fn((target: string) => {
      if (target === paths.root) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
    });
    const repair = jest.fn(() => false);
    expect(() => enclaveManagerTestHelpers.removePrivateState(wrapperConfig, paths, { remove, repair })).toThrow(
      /failed to repair private state permissions/,
    );
    expect(repair).toHaveBeenCalledWith(
      [paths.root, paths.ingressRoot],
      undefined,
      undefined,
      undefined,
      undefined,
      'awf-enclave-mcp-server:local',
    );
    expect(remove.mock.calls.filter(([target]) => target === paths.root)).toHaveLength(1);
  });
});
