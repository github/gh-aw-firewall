import type { WrapperConfig } from '../../types';
import { logger } from '../../logger';
import { setAwfDockerHost, startContainers } from '../../docker-manager';
import { privateSocketDockerHost } from '../../private-host-sockets';
import { probeSplitFilesystem } from '../../dind-probe';
import { runDindBootstrap } from '../../dind-bootstrap';
import { takeStaticGithubExecutorCapability } from '../../enclave/static-github-handoff';
import { initializeEnclaveStartupProgress, updateEnclaveStartupProgress } from '../../enclave/startup-progress';
import { resolveExternalRuntimeBackend } from '../../external-runtime-backend-resolver';
import { CloudHypervisorUnsupportedHostError } from '../../cloud-hypervisor/errors';
import { writeStartupFailureDiagnostic } from '../main-action-startup-diagnostics';
import { buildCleanupFn } from '../main-action-cleanup';
import type { MainActionLifecycleState } from './exit-handling';
import { initializeStartupProgress } from './startup-progress';
import { setupDockerHost } from './docker-host-setup';
import { getAwfDockerBinary, setAwfDockerBinary } from '../../docker-host';
import { resolveTrustedNvxHostTool } from '../../nvx/preflight';
import { initializeRuntimePreflight, runRuntimePreflight } from './runtime-preflight';

jest.mock('../../logger');
jest.mock('../../docker-manager', () => ({ setAwfDockerHost: jest.fn(), startContainers: jest.fn() }));
jest.mock('../../private-host-sockets');
jest.mock('../../dind-probe');
jest.mock('../../dind-bootstrap');
jest.mock('../../nvx/preflight', () => ({ resolveTrustedNvxHostTool: jest.fn() }));
jest.mock('../../enclave/static-github-handoff');
jest.mock('../../enclave/startup-progress');
jest.mock('../../external-runtime-backend-resolver');
jest.mock('../main-action-startup-diagnostics');
jest.mock('../main-action-cleanup');

describe('main action startup phases', () => {
  let config: WrapperConfig;
  let state: MainActionLifecycleState;

  beforeEach(() => {
    jest.resetAllMocks();
    config = {
      workDir: '/synthetic/awf-test',
      allowedDomains: ['github.com'],
      agentCommand: 'echo hi',
    } as WrapperConfig;
    state = {
      exitCode: 0,
      containersStarted: false,
      agentCommandStarted: false,
      hostIptablesSetup: false,
      cloudHypervisorPrimaryPreflightPassed: false,
      performCleanup: jest.fn(),
      startupExitState: {
        startedAt: Date.now(), lastProgressWrite: 'not-attempted', progressWriteFailures: 0,
      },
    };
    jest.mocked(probeSplitFilesystem).mockResolvedValue({
      prefix: undefined, splitDetected: false, inconclusive: false,
    });
    jest.mocked(resolveTrustedNvxHostTool).mockResolvedValue('/usr/bin/docker');
    setAwfDockerBinary(undefined);
    jest.mocked(buildCleanupFn).mockReturnValue(jest.fn().mockResolvedValue(undefined));
  });

  describe('startup progress', () => {
    it('takes enclave capability custody before initializing progress', () => {
      config.enclaves = { enabled: true } as WrapperConfig['enclaves'];
      initializeStartupProgress(config, state);
      expect(takeStaticGithubExecutorCapability).toHaveBeenCalledWith(config, process.env);
      expect(jest.mocked(takeStaticGithubExecutorCapability).mock.invocationCallOrder[0])
        .toBeLessThan(jest.mocked(initializeEnclaveStartupProgress).mock.invocationCallOrder[0]);
    });

    it('does not take a capability without enclaves', () => {
      initializeStartupProgress(config, state);
      expect(takeStaticGithubExecutorCapability).not.toHaveBeenCalled();
    });

    it('tracks diagnostic failures without losing the first reason or exceeding the bound', () => {
      initializeStartupProgress(config, state);
      const publish = jest.mocked(initializeEnclaveStartupProgress).mock.calls[0][1]!;
      const progress = { schemaVersion: 1 } as Parameters<typeof publish>[0];
      jest.mocked(writeStartupFailureDiagnostic)
        .mockImplementationOnce((_config, _error, _phase, rejected) => {
          rejected?.('unsafe-symlink');
          return 'unsafe-target';
        })
        .mockImplementationOnce((_config, _error, _phase, rejected) => {
          rejected?.('unsafe-link-count');
          return 'unsafe-target';
        })
        .mockReturnValue('written');
      state.startupExitState.progressWriteFailures = 999998;
      publish(progress);
      publish(progress);
      publish(progress);
      expect(state.startupExitState).toMatchObject({
        lastProgressWrite: 'written', progressWriteFailures: 999999,
        firstProgressWriteFailure: 'unsafe-symlink', lastProgressWriteFailure: 'unsafe-link-count',
      });
      expect(writeStartupFailureDiagnostic).toHaveBeenCalledWith(
        config, expect.objectContaining({ message: 'Enclave startup in progress' }),
        'enclave-startup-progress', expect.any(Function),
      );
    });
  });

  describe('Docker host setup', () => {
    it('uses the private host socket before probing and applies the prefix before bootstrap', async () => {
      config.awfDockerHost = '/var/run/docker.sock';
      jest.mocked(privateSocketDockerHost).mockReturnValue('unix:///private/docker.sock');
      jest.mocked(probeSplitFilesystem).mockImplementationOnce(async () => {
        expect(setAwfDockerHost).toHaveBeenCalledWith('unix:///private/docker.sock');
        return { prefix: '/host', splitDetected: true, inconclusive: false };
      });
      jest.mocked(runDindBootstrap).mockImplementationOnce(async (candidate) => {
        expect(candidate).toBe(config);
        expect(candidate.dockerHostPathPrefix).toBe('/host');
      });
      await setupDockerHost(config);
      expect(probeSplitFilesystem).toHaveBeenCalledWith(config.workDir);
      expect(runDindBootstrap).toHaveBeenCalledTimes(1);
    });

    it('uses the configured host but skips probing and bootstrap with an explicit prefix', async () => {
      config.awfDockerHost = '/var/run/docker.sock';
      config.dockerHostPathPrefix = '/host';
      await setupDockerHost(config);
      expect(setAwfDockerHost).toHaveBeenCalledWith(config.awfDockerHost);
      expect(probeSplitFilesystem).not.toHaveBeenCalled();
      expect(runDindBootstrap).not.toHaveBeenCalled();
    });

    it('warns and bootstraps when no known prefix works', async () => {
      jest.mocked(probeSplitFilesystem).mockResolvedValueOnce({
        prefix: undefined, splitDetected: true, inconclusive: false,
      });
      await setupDockerHost(config);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('no known prefix worked'));
      expect(runDindBootstrap).toHaveBeenCalledWith(config);
    });

    it('sets the validated NVX self-hosted endpoint before probing and rejects a detected split topology', async () => {
      config.containerRuntime = 'nvx';
      config.awfDockerHost = 'unix:///run/docker.sock';
      const environment = jest.replaceProperty(process, 'env', {
        ...process.env, GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted',
      });
      delete process.env.DOCKER_CONTEXT;
      try {
        jest.mocked(probeSplitFilesystem).mockImplementationOnce(async () => {
          expect(setAwfDockerHost).toHaveBeenCalledWith(config.awfDockerHost);
          expect(getAwfDockerBinary()).toBe('/usr/bin/docker');
          return { prefix: '/host', splitDetected: true, inconclusive: false };
        });

        await expect(setupDockerHost(config)).rejects.toThrow(/split runner\/Docker filesystem/);
        expect(runDindBootstrap).not.toHaveBeenCalled();
      } finally {
        environment.restore();
      }
    });

    it('passes skip-pull to the shared filesystem probe', async () => {
      config.skipPull = true;
      await setupDockerHost(config);
      expect(probeSplitFilesystem).toHaveBeenCalledWith(config.workDir, { skipPull: true });
    });

    it('fails before probing when the trusted NVX Docker client cannot be resolved', async () => {
      config.containerRuntime = 'nvx';
      const environment = jest.replaceProperty(process, 'env', {
        ...process.env, GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'self-hosted',
      });
      delete process.env.DOCKER_CONTEXT;
      jest.mocked(resolveTrustedNvxHostTool).mockRejectedValueOnce(new Error('untrusted Docker'));
      try {
        await expect(setupDockerHost(config)).rejects.toThrow('untrusted Docker');
        expect(probeSplitFilesystem).not.toHaveBeenCalled();
      } finally {
        environment.restore();
      }
    });

    it.each([
      [{ prefix: undefined, splitDetected: false, inconclusive: false }, undefined],
      [{ prefix: undefined, splitDetected: true, inconclusive: false }, /split runner\/Docker filesystem/],
      [{ prefix: '/host', splitDetected: false, inconclusive: false }, /split runner\/Docker filesystem/],
      [{ prefix: undefined, splitDetected: false, inconclusive: true }, /could not verify the shared/],
    ])('requires confirmed shared storage for self-hosted runners: %j', async (result, error) => {
      config.containerRuntime = 'cloud-hypervisor';
      config.cloudHypervisor = { selfHosted: true } as WrapperConfig['cloudHypervisor'];
      const environment = jest.replaceProperty(process, 'env', { ...process.env });
      delete process.env.DOCKER_CONTEXT;
      delete process.env.DOCKER_HOST;
      try {
        jest.mocked(probeSplitFilesystem).mockResolvedValueOnce(result);
        if (error) await expect(setupDockerHost(config)).rejects.toThrow(error);
        else await expect(setupDockerHost(config)).resolves.toBeUndefined();
        expect(runDindBootstrap).not.toHaveBeenCalled();
      } finally {
        environment.restore();
      }
    });

    it('rejects an explicit filesystem prefix for self-hosted runners', async () => {
      config.containerRuntime = 'cloud-hypervisor';
      config.cloudHypervisor = { selfHosted: true } as WrapperConfig['cloudHypervisor'];
      config.dockerHostPathPrefix = '/host';
      const environment = jest.replaceProperty(process, 'env', { ...process.env });
      delete process.env.DOCKER_CONTEXT;
      delete process.env.DOCKER_HOST;
      try {
        await expect(setupDockerHost(config)).rejects.toThrow(/split runner\/Docker filesystem/);
        expect(probeSplitFilesystem).not.toHaveBeenCalled();
        expect(runDindBootstrap).not.toHaveBeenCalled();
      } finally {
        environment.restore();
      }
    });

    it('propagates probe failures without bootstrapping', async () => {
      const failure = new Error('probe failed');
      jest.mocked(probeSplitFilesystem).mockRejectedValueOnce(failure);
      await expect(setupDockerHost(config)).rejects.toBe(failure);
      expect(runDindBootstrap).not.toHaveBeenCalled();
    });
  });

  describe('runtime preflight', () => {
    const makeBackend = () => ({
      runtime: 'cloud-hypervisor' as const,
      preflight: jest.fn().mockResolvedValue(undefined),
      start: jest.fn(), exec: jest.fn(), collectDiagnostics: jest.fn(), stop: jest.fn(),
    });

    it('selects the backend and builds cleanup with live lifecycle getters before preflight', () => {
      const backend = makeBackend();
      jest.mocked(resolveExternalRuntimeBackend).mockReturnValueOnce(backend);
      initializeRuntimePreflight(config, state);
      expect(updateEnclaveStartupProgress).toHaveBeenCalledWith(config, { stage: 'runtime-preflight' });
      expect(jest.mocked(updateEnclaveStartupProgress).mock.invocationCallOrder[0])
        .toBeLessThan(jest.mocked(resolveExternalRuntimeBackend).mock.invocationCallOrder[0]);
      expect(resolveExternalRuntimeBackend).toHaveBeenCalledWith(config, startContainers);
      expect(state.externalRuntimeBackend).toBe(backend);
      expect(backend.preflight).not.toHaveBeenCalled();
      const [candidate, containersStarted, hostIptablesSetup, cleanupBackend] =
        jest.mocked(buildCleanupFn).mock.calls[0];
      expect(candidate).toBe(config);
      expect(cleanupBackend).toBe(backend);
      state.containersStarted = true;
      state.hostIptablesSetup = true;
      expect(containersStarted()).toBe(true);
      expect(hostIptablesSetup()).toBe(true);
      expect(state.performCleanup).toBe(jest.mocked(buildCleanupFn).mock.results[0].value);
    });

    it('records enclave preflight evidence only after success', async () => {
      config.enclaves = { enabled: true } as WrapperConfig['enclaves'];
      const backend = makeBackend();
      state.externalRuntimeBackend = backend;
      backend.preflight.mockImplementationOnce(async () => {
        expect(state.cloudHypervisorPrimaryPreflightPassed).toBe(false);
      });
      await runRuntimePreflight(config, state);
      expect(backend.preflight).toHaveBeenCalledTimes(1);
      expect(state.cloudHypervisorPrimaryPreflightPassed).toBe(true);
      expect(updateEnclaveStartupProgress).toHaveBeenLastCalledWith(config, {
        hostPreflight: expect.objectContaining({
          scope: 'enclave-runtime',
          checks: expect.arrayContaining([expect.objectContaining({ id: 'primary-runtime', result: 'passed' })]),
        }),
      });
    });

    it('falls back to Docker and replaces cleanup on unsupported non-enclave hosts', async () => {
      config.containerRuntime = 'cloud-hypervisor';
      config.cloudHypervisor = { previewEnabled: true } as WrapperConfig['cloudHypervisor'];
      const backend = makeBackend();
      state.externalRuntimeBackend = backend;
      backend.preflight.mockRejectedValueOnce(new CloudHypervisorUnsupportedHostError('KVM unavailable'));
      await runRuntimePreflight(config, state);
      expect(config.containerRuntime).toBeUndefined();
      expect(config.cloudHypervisor).toBeUndefined();
      expect(state.externalRuntimeBackend).toBeUndefined();
      expect(buildCleanupFn).toHaveBeenCalledWith(config, expect.any(Function), expect.any(Function));
      expect(state.performCleanup).toBe(jest.mocked(buildCleanupFn).mock.results[0].value);
    });

    it.each([
      { selfHosted: true }, { customRootfsPath: '/opt/custom.ext4' },
    ])('fails without a Docker fallback when preflight fails for %j', async profile => {
      config.containerRuntime = 'cloud-hypervisor';
      config.cloudHypervisor = { previewEnabled: true, ...profile } as WrapperConfig['cloudHypervisor'];
      const backend = makeBackend();
      state.externalRuntimeBackend = backend;
      const failure = new CloudHypervisorUnsupportedHostError('KVM unavailable');
      backend.preflight.mockRejectedValueOnce(failure);
      await expect(runRuntimePreflight(config, state)).rejects.toBe(failure);
      expect(state.externalRuntimeBackend).toBe(backend);
      expect(config.containerRuntime).toBe('cloud-hypervisor');
      expect(buildCleanupFn).not.toHaveBeenCalled();
    });

    it.each([true, false])('propagates preflight failure with enclaves enabled: %s', async (enclavesEnabled) => {
      config.enclaves = { enabled: enclavesEnabled } as WrapperConfig['enclaves'];
      const backend = makeBackend();
      state.externalRuntimeBackend = backend;
      const failure = enclavesEnabled
        ? new CloudHypervisorUnsupportedHostError('KVM unavailable')
        : new Error('preflight failed');
      backend.preflight.mockRejectedValueOnce(failure);
      await expect(runRuntimePreflight(config, state)).rejects.toBe(failure);
      expect(state.externalRuntimeBackend).toBe(backend);
      expect(state.cloudHypervisorPrimaryPreflightPassed).toBe(false);
      expect(buildCleanupFn).not.toHaveBeenCalled();
    });
  });
});
