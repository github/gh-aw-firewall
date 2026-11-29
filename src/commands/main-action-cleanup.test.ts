import './main-action-enclave-mocks.test-utils';
import { mainActionFsMocks } from './main-action-fs-mock.test-utils';
import { createMainAction, testHelpers } from './main-action';
import { buildCleanupFn } from './main-action-cleanup';
import { cleanupExternalRuntime } from './cleanup/external-runtime';
import { shutdownEnclaves } from './cleanup/enclave-shutdown';
import { preserveEnclaveAudit, markIncompleteEnclaveAudit } from './cleanup/audit-preservation';
import { teardownInfrastructure } from './cleanup/infrastructure-teardown';
import { captureEnclaveStartupDiagnostics } from '../enclave/startup-diagnostics';
import * as dockerHostLifecycle from '../enclave/docker-lifecycle';
import * as dynamicDelegation from '../enclave/dynamic-delegation';
import {
  MAIN_ACTION_STUB_CONFIG,
  describeMainAction,
  makeEnclaveConfig,
} from './main-action.test-utils';
import type { WrapperConfig } from '../types';
import { RoutingFailureExitError } from '../routing/bootstrap';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';

const {
  writeFileSync: mockWriteFileSync,
  openSync: mockOpenSync,
  fchmodSync: mockFchmodSync,
} = mainActionFsMocks;

describeMainAction(({
  mockedLogger,
  mockedDockerManager,
  mockedHostIptables,
  mockedCliWorkflow,
  mockedSignalHandler,
  mockedValidateOptions,
  mockedEnclaveGateway,
  mockedEnclaveGithubGateway,
  mockedExternalRuntimeResolver,
  mockedEnclaveHostLifecycle,
  platformHarness,
}) => {
  let processExitSpy: jest.SpyInstance;
  let getOptionValueSource: jest.Mock;

  beforeEach(() => {
    processExitSpy = platformHarness.processExitSpy;
    getOptionValueSource = platformHarness.getOptionValueSource;
  });

  describe('performCleanup with keepContainers=true', () => {
    it('logs preserved paths and skips cleanup when keepContainers is true', async () => {
      const configWithKeep = { ...MAIN_ACTION_STUB_CONFIG, keepContainers: true };
      mockedValidateOptions.validateOptions.mockReturnValue(
        configWithKeep as unknown as import('../types').WrapperConfig
      );
      mockedCliWorkflow.runMainWorkflow.mockImplementation(async (_config, _deps, callbacks) => {
        await callbacks.performCleanup();
        return 0;
      });
      const action = createMainAction(getOptionValueSource);
      await action(['echo hi'], {});
      // cleanup should NOT be called (keepContainers=true)
      expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
      expect(mockedLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Configuration files preserved')
      );
    });

    it('quiesces an external runtime through its preserve hook', async () => {
      const preserve = jest.fn().mockResolvedValue(undefined);
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn(),
        start: jest.fn(),
        exec: jest.fn(),
        collectDiagnostics: jest.fn(),
        stop: jest.fn(),
        preserve,
      };
      const cleanup = testHelpers.buildCleanupFn(
        {
          ...MAIN_ACTION_STUB_CONFIG,
          keepContainers: true,
          diagnosticLogs: true,
        },
        () => false,
        () => false,
        backend,
      );

      await cleanup();

      expect(backend.collectDiagnostics).toHaveBeenCalledTimes(1);
      expect(preserve).toHaveBeenCalledTimes(1);
      expect(backend.stop).not.toHaveBeenCalled();
    });
  });

  describe('external runtime cleanup failures', () => {
    it.each([
      ['resolving', false],
      ['resolving', true],
      ['rejecting', false],
      ['rejecting', true],
    ] as const)('preserves a %s thenable rejection through cleanup (unified=%s)', async (kind, unified) => {
      const then = jest.fn((resolve: (value: undefined) => void, reject: (error: Error) => void) => {
        if (kind === 'resolving') resolve(undefined);
        else reject(new Error('thenable was assimilated'));
      });
      const failure = { then };
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn(), start: jest.fn(), exec: jest.fn(),
        collectDiagnostics: jest.fn(), stop: jest.fn().mockRejectedValue(failure),
      };
      const config = {
        ...MAIN_ACTION_STUB_CONFIG,
        ...(unified ? { containerRuntime: 'cloud-hypervisor', enclaves: { enabled: true } } : {}),
      } as WrapperConfig;

      await expect(buildCleanupFn(config, () => true, () => true, backend)()).rejects.toBe(failure);

      expect(then).not.toHaveBeenCalled();
      expect(dockerHostLifecycle.stopDockerEnclaveLifecycle).toHaveBeenCalledTimes(1);
      expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle).toHaveBeenCalledTimes(1);
      expect(mockedDockerManager.preserveIptablesAudit).toHaveBeenCalledTimes(1);
      expect(mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway).toHaveBeenCalledTimes(unified ? 0 : 1);
      expect(mockedDockerManager.stopContainers).toHaveBeenCalledTimes(unified ? 0 : 1);
    });

    it('retains a falsy external runtime rejection after teardown', async () => {
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn(), start: jest.fn(), exec: jest.fn(),
        collectDiagnostics: jest.fn(), stop: jest.fn().mockRejectedValue(undefined),
      };

      await expect(buildCleanupFn(MAIN_ACTION_STUB_CONFIG, () => true, () => false, backend)())
        .rejects.toBeUndefined();
      expect(mockedDockerManager.preserveIptablesAudit).toHaveBeenCalledTimes(1);
      expect(mockedDockerManager.stopContainers).toHaveBeenCalledTimes(1);
    });

    it('prioritizes audit recovery over a thenable runtime rejection', async () => {
      const failure = { then: jest.fn() };
      const auditError = new Error('audit recovery failed');
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn(), start: jest.fn(), exec: jest.fn(),
        collectDiagnostics: jest.fn(), stop: jest.fn().mockRejectedValue(failure),
      };
      mockedDockerManager.preserveIptablesAudit.mockImplementationOnce(() => { throw auditError; });

      await expect(buildCleanupFn(MAIN_ACTION_STUB_CONFIG, () => true, () => false, backend)())
        .rejects.toBe(auditError);
      expect(failure.then).not.toHaveBeenCalled();
      expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle).toHaveBeenCalledTimes(1);
      expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
    });

    it.each([false, true])('prioritizes audit recovery over external runtime failure (unified=%s)', async (unified) => {
      const runtimeError = new Error('runtime cleanup failed');
      const auditError = new Error('audit recovery failed');
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn(), start: jest.fn(), exec: jest.fn(),
        collectDiagnostics: jest.fn(), stop: jest.fn().mockRejectedValue(runtimeError),
      };
      mockedDockerManager.preserveIptablesAudit.mockImplementationOnce(() => { throw auditError; });
      const cleanup = buildCleanupFn(
        {
          ...MAIN_ACTION_STUB_CONFIG,
          ...(unified ? { containerRuntime: 'cloud-hypervisor', enclaves: { enabled: true } } : {}),
        } as WrapperConfig,
        () => true, () => true, backend,
      );

      await expect(cleanup()).rejects.toBe(auditError);

      expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle).toHaveBeenCalled();
      expect(mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway).not.toHaveBeenCalled();
      expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
      expect(mockedHostIptables.cleanupHostIptables).not.toHaveBeenCalled();
      expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
    });

    it.each(['docker', 'delegation', 'cloud-hypervisor'])('retains the %s lifecycle failure when audit recovery also fails', async (phase) => {
      const lifecycleError = new Error(`${phase} cleanup uncertain`);
      const auditError = new Error('audit recovery failed');
      if (phase === 'docker') {
        jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle).mockRejectedValueOnce(lifecycleError);
        jest.mocked(dynamicDelegation.stopEnclaveDynamicDelegation)
          .mockRejectedValueOnce(new Error('delegation also failed'));
      } else if (phase === 'delegation') {
        jest.mocked(dynamicDelegation.stopEnclaveDynamicDelegation).mockRejectedValueOnce(lifecycleError);
      } else {
        mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle.mockRejectedValueOnce(lifecycleError);
      }
      jest.mocked(dockerHostLifecycle.isDockerEnclaveSelected).mockReturnValueOnce(true);
      mockedDockerManager.preserveIptablesAudit.mockImplementationOnce(() => { throw auditError; });

      await expect(buildCleanupFn(
        MAIN_ACTION_STUB_CONFIG, () => true, () => true,
      )()).rejects.toBe(lifecycleError);

      expect(dynamicDelegation.stopEnclaveDynamicDelegation).toHaveBeenCalledTimes(1);
      expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle).toHaveBeenCalledTimes(1);
      expect(mockedDockerManager.preserveIptablesAudit).toHaveBeenCalledTimes(1);
      expect(mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway).not.toHaveBeenCalled();
      expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
      expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
    });

    it('stops the host lifecycle even when reading container state fails', async () => {
      const failure = new Error('container state unavailable');
      await expect(buildCleanupFn(
        MAIN_ACTION_STUB_CONFIG,
        () => { throw failure; },
        () => false,
      )()).rejects.toBe(failure);

      expect(dockerHostLifecycle.stopDockerEnclaveLifecycle).not.toHaveBeenCalled();
      expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle).toHaveBeenCalledTimes(1);
      expect(mockedDockerManager.preserveIptablesAudit).not.toHaveBeenCalled();
      expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
    });

    it('prioritizes VM shutdown failure over Docker shutdown and audit recovery failures', async () => {
      const vmError = new Error('VM cleanup uncertain');
      jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle)
        .mockRejectedValueOnce(new Error('Docker cleanup uncertain'));
      mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle.mockRejectedValueOnce(vmError);
      mockedDockerManager.preserveIptablesAudit
        .mockImplementationOnce(() => { throw new Error('audit recovery failed'); });

      await expect(buildCleanupFn(
        MAIN_ACTION_STUB_CONFIG, () => true, () => true,
      )()).rejects.toBe(vmError);

      expect(mockedDockerManager.preserveIptablesAudit).toHaveBeenCalledTimes(1);
      expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
      expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
    });

    it('propagates infrastructure failure instead of a pending generic runtime failure', async () => {
      const infrastructureError = new Error('work directory cleanup failed');
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn(), start: jest.fn(), exec: jest.fn(),
        collectDiagnostics: jest.fn(), stop: jest.fn().mockRejectedValue(new Error('runtime cleanup failed')),
      };
      mockedDockerManager.cleanup.mockRejectedValueOnce(infrastructureError);

      await expect(buildCleanupFn(
        MAIN_ACTION_STUB_CONFIG, () => true, () => true, backend,
      )()).rejects.toBe(infrastructureError);

      expect(mockedDockerManager.stopContainers).toHaveBeenCalledTimes(1);
      expect(mockedHostIptables.cleanupHostIptables).toHaveBeenCalledTimes(1);
    });

    it('closes admissions before external diagnostics and drains Docker before delegation and the broker', async () => {
      const events: string[] = [];
      jest.mocked(dockerHostLifecycle.closeDockerEnclaveAdmissions)
        .mockImplementationOnce(() => { events.push('close-docker'); });
      mockedEnclaveHostLifecycle.closeCloudHypervisorEnclaveAdmissions
        .mockImplementationOnce(() => { events.push('close-vm'); });
      jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle)
        .mockImplementationOnce(async () => { events.push('docker'); });
      jest.mocked(dynamicDelegation.stopEnclaveDynamicDelegation)
        .mockImplementationOnce(async () => { events.push('delegation'); });
      mockedEnclaveGateway.shutdownEnclaveGateway
        .mockImplementationOnce(async () => { events.push('broker'); });
      mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle
        .mockImplementationOnce(async () => { events.push('vm'); });
      mockedDockerManager.preserveIptablesAudit
        .mockImplementationOnce(() => { events.push('audit'); return true; });
      mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway
        .mockImplementationOnce(async () => { events.push('disconnect'); });
      mockedDockerManager.stopContainers.mockImplementationOnce(async () => { events.push('containers'); });
      mockedHostIptables.cleanupHostIptables.mockImplementationOnce(async () => { events.push('iptables'); });
      mockedDockerManager.cleanup.mockImplementationOnce(async () => { events.push('workdir'); });
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn(), start: jest.fn(), exec: jest.fn(),
        collectDiagnostics: jest.fn(async () => { events.push('diagnostics'); }),
        stop: jest.fn(async () => { events.push('external'); }),
      };

      await buildCleanupFn(
        { ...MAIN_ACTION_STUB_CONFIG, diagnosticLogs: true },
        () => true, () => true, backend,
      )();

      expect(events).toEqual([
        'close-vm', 'close-docker', 'diagnostics', 'external', 'docker', 'delegation',
        'broker', 'vm', 'audit', 'disconnect', 'containers', 'iptables', 'workdir',
      ]);
    });

    it.each([false, true])('drains Docker host executions before broker/network teardown (keep=%s)', async (keepContainers) => {
      const cleanup = testHelpers.buildCleanupFn(
        { ...MAIN_ACTION_STUB_CONFIG, keepContainers }, () => true, () => false,
      );
      await cleanup('SIGTERM');
      expect(jest.mocked(dockerHostLifecycle.closeDockerEnclaveAdmissions).mock.invocationCallOrder[0])
        .toBeLessThan(jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle).mock.invocationCallOrder[0]);
      expect(jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle).mock.invocationCallOrder[0])
        .toBeLessThan(mockedEnclaveGateway.shutdownEnclaveGateway.mock.invocationCallOrder[0]);
      expect(jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle).mock.invocationCallOrder[0])
        .toBeLessThan(mockedDockerManager.stopContainers.mock.invocationCallOrder[0]);
    });

    it('retains seeds and infrastructure when Docker host cleanup is uncertain', async () => {
      jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle)
        .mockRejectedValueOnce(new Error('Docker recovery pending'));
      const cleanup = testHelpers.buildCleanupFn(
        { ...MAIN_ACTION_STUB_CONFIG }, () => true, () => false,
      );
      await expect(cleanup()).rejects.toThrow('Docker recovery pending');
      expect(mockedEnclaveGateway.shutdownEnclaveGateway).not.toHaveBeenCalled();
      expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
      expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
    });

    it('sweeps delegated identities after Docker drain failure and preserves the Docker error', async () => {
      const dockerError = new Error('Docker recovery pending');
      jest.mocked(dockerHostLifecycle.isDockerEnclaveSelected).mockReturnValueOnce(true);
      jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle).mockRejectedValueOnce(dockerError);
      const cleanup = testHelpers.buildCleanupFn(
        { ...MAIN_ACTION_STUB_CONFIG }, () => false, () => false,
      );
      await expect(cleanup()).rejects.toBe(dockerError);
      expect(dynamicDelegation.stopEnclaveDynamicDelegation).toHaveBeenCalledTimes(1);
      expect(mockedEnclaveGateway.shutdownEnclaveGateway).not.toHaveBeenCalled();
      expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
      expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
    });

    it.each([false, true])('drains Docker before delegation shutdown and preserves failed revocation (containers started=%s)', async (containersStarted) => {
      jest.mocked(dockerHostLifecycle.isDockerEnclaveSelected).mockReturnValueOnce(true);
      jest.mocked(dynamicDelegation.stopEnclaveDynamicDelegation)
        .mockRejectedValueOnce(new Error('delegation revocation pending'));
      const cleanup = testHelpers.buildCleanupFn(
        { ...MAIN_ACTION_STUB_CONFIG }, () => containersStarted, () => false,
      );
      await expect(cleanup()).rejects.toThrow('delegation revocation pending');
      expect(jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle).mock.invocationCallOrder[0])
        .toBeLessThan(jest.mocked(dynamicDelegation.stopEnclaveDynamicDelegation).mock.invocationCallOrder[0]);
      expect(mockedEnclaveGateway.shutdownEnclaveGateway).not.toHaveBeenCalled();
      expect(mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway).not.toHaveBeenCalled();
      expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
      expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
    });

    it('continues generic cleanup and then rethrows the runtime failure', async () => {
      const runtimeError = new Error('External runtime teardown failed');
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn(),
        start: jest.fn(),
        exec: jest.fn(),
        collectDiagnostics: jest.fn(),
        stop: jest.fn().mockRejectedValue(runtimeError),
      };
      const cleanup = testHelpers.buildCleanupFn(
        {
          ...MAIN_ACTION_STUB_CONFIG,
          keepContainers: false,
          diagnosticLogs: true,
        },
        () => false,
        () => false,
        backend,
      );

      await expect(cleanup()).rejects.toBe(runtimeError);
      expect(backend.collectDiagnostics).toHaveBeenCalledTimes(1);
      expect(mockedDockerManager.cleanup).toHaveBeenCalled();
      expect(mockedLogger.warn).toHaveBeenCalledWith(
        'External runtime cleanup failed; continuing with infrastructure teardown.',
        runtimeError,
      );
    });

    describe('Cloud Hypervisor enclave cleanup ordering', () => {
      it('preserves supporting infrastructure and private state when primary VM cleanup fails', async () => {
        const failure = new Error('primary VMM cleanup uncertain');
        const backend = {
          runtime: 'cloud-hypervisor',
          preflight: jest.fn(), start: jest.fn(), exec: jest.fn(),
          collectDiagnostics: jest.fn(), stop: jest.fn().mockRejectedValue(failure),
        };
        const cleanup = testHelpers.buildCleanupFn(
          {
            ...MAIN_ACTION_STUB_CONFIG, containerRuntime: 'cloud-hypervisor',
            enclaves: { enabled: true },
          } as WrapperConfig,
          () => true, () => false, backend,
        );
        await expect(cleanup('SIGTERM')).rejects.toBe(failure);
        expect(mockedEnclaveHostLifecycle.closeCloudHypervisorEnclaveAdmissions)
          .toHaveBeenCalled();
        expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle)
          .toHaveBeenCalled();
        expect(mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway).not.toHaveBeenCalled();
        expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
        expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
      });

      it('closes host admissions before broker shutdown on the shared cleanup path', async () => {
        const cleanup = testHelpers.buildCleanupFn(
          { ...MAIN_ACTION_STUB_CONFIG }, () => true, () => false,
        );
        await cleanup('SIGTERM');
        expect(mockedEnclaveHostLifecycle.closeCloudHypervisorEnclaveAdmissions)
          .toHaveBeenCalledWith(expect.objectContaining({ workDir: MAIN_ACTION_STUB_CONFIG.workDir }));
        expect(mockedEnclaveHostLifecycle.closeCloudHypervisorEnclaveAdmissions.mock.invocationCallOrder[0])
          .toBeLessThan(mockedEnclaveGateway.shutdownEnclaveGateway.mock.invocationCallOrder[0]);
        expect(mockedEnclaveGateway.shutdownEnclaveGateway.mock.invocationCallOrder[0])
          .toBeLessThan(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle.mock.invocationCallOrder[0]);
        expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle.mock.invocationCallOrder[0])
          .toBeLessThan(mockedDockerManager.stopContainers.mock.invocationCallOrder[0]);
      });

      it('closes the host backend before propagating container teardown failure', async () => {
        const failure = new Error('compose down failed');
        mockedDockerManager.stopContainers.mockRejectedValueOnce(failure);
        const cleanup = testHelpers.buildCleanupFn(
          { ...MAIN_ACTION_STUB_CONFIG }, () => true, () => false,
        );
        await expect(cleanup()).rejects.toBe(failure);
        expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle).toHaveBeenCalledTimes(1);
        expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle.mock.invocationCallOrder[0])
          .toBeLessThan(mockedDockerManager.stopContainers.mock.invocationCallOrder[0]);
        expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
      });

      it('closes the host backend when broker draining fails, before disconnecting its data plane', async () => {
        mockedEnclaveGateway.shutdownEnclaveGateway.mockRejectedValueOnce(new Error('broker shutdown failed'));
        const cleanup = testHelpers.buildCleanupFn(
          { ...MAIN_ACTION_STUB_CONFIG }, () => true, () => false,
        );
        await cleanup();
        expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle).toHaveBeenCalledTimes(1);
        expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle.mock.invocationCallOrder[0])
          .toBeLessThan(mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway.mock.invocationCallOrder[0]);
      });

      it('closes the host backend before propagating audit-preservation failure', async () => {
        const failure = new Error('audit preservation failed');
        mockedDockerManager.preserveIptablesAudit.mockImplementationOnce(() => { throw failure; });
        const cleanup = testHelpers.buildCleanupFn(
          { ...MAIN_ACTION_STUB_CONFIG }, () => true, () => false,
        );
        await expect(cleanup()).rejects.toBe(failure);
        expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle).toHaveBeenCalledTimes(1);
        expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
        expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
      });

      it('does not delete generic work state when host backend cleanup is uncertain', async () => {
        mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle
          .mockRejectedValueOnce(new Error('host cleanup uncertain'));
        const cleanup = testHelpers.buildCleanupFn(
          { ...MAIN_ACTION_STUB_CONFIG, enclaves: { enabled: true } } as WrapperConfig,
          () => true, () => false,
        );
        await expect(cleanup()).rejects.toThrow('host cleanup uncertain');
        expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
        expect(mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway).not.toHaveBeenCalled();
        expect(mockedDockerManager.cleanup).not.toHaveBeenCalled();
      });
    });
  });

  describe('external runtime diagnostics', () => {
    it('aggregates backend and Docker diagnostics with explicit failures', async () => {
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn().mockResolvedValue(undefined),
        start: jest.fn(),
        exec: jest.fn(),
        collectDiagnostics: jest.fn().mockResolvedValue(undefined),
        stop: jest.fn(),
      };
      let collectDiagnostics!: (workDir: string) => Promise<void>;
      mockedExternalRuntimeResolver.resolveExternalRuntimeBackend
        .mockReturnValueOnce(backend);
      mockedCliWorkflow.runMainWorkflow.mockImplementationOnce(
        async (_config, dependencies) => {
          collectDiagnostics = dependencies.collectDiagnosticLogs!;
          return 0;
        },
      );

      const action = createMainAction(getOptionValueSource);
      await action(['echo hi'], {});
      await expect(collectDiagnostics('/tmp/awf')).resolves.toBeUndefined();
      expect(backend.collectDiagnostics).toHaveBeenCalledTimes(1);
      expect(mockedDockerManager.collectDiagnosticLogs)
        .toHaveBeenCalledWith('/tmp/awf');

      backend.collectDiagnostics.mockRejectedValueOnce(
        new Error('backend diagnostics failed'),
      );
      mockedDockerManager.collectDiagnosticLogs.mockRejectedValueOnce(
        'docker diagnostics failed',
      );
      await expect(collectDiagnostics('/tmp/awf')).rejects.toThrow(
        /backend diagnostics failed; docker diagnostics failed/,
      );
    });
  });

  describe('performCleanup with containers started', () => {
    it('stops containers and cleans host iptables when both flags are set', async () => {
      const configWithFlags = { ...MAIN_ACTION_STUB_CONFIG, keepContainers: false };
      mockedValidateOptions.validateOptions.mockReturnValue(
        configWithFlags as unknown as import('../types').WrapperConfig
      );
      mockedDockerManager.stopContainers.mockResolvedValue(undefined);
      mockedHostIptables.cleanupHostIptables.mockResolvedValue(undefined);
      mockedDockerManager.cleanup.mockResolvedValue(undefined);

      // Make runMainWorkflow call both onContainersStarted and onHostIptablesSetup
      mockedCliWorkflow.runMainWorkflow.mockImplementation(
        async (_config, _deps, callbacks) => {
          callbacks.onHostIptablesSetup?.();
          callbacks.onContainersStarted?.();
          await callbacks.performCleanup();
          return 0;
        }
      );

      const action = createMainAction(getOptionValueSource);
      await action(['echo hi'], {});

      expect(mockedDockerManager.preserveIptablesAudit).toHaveBeenCalled();
      expect(mockedDockerManager.stopContainers).toHaveBeenCalled();
      expect(mockedHostIptables.cleanupHostIptables).toHaveBeenCalled();
      expect(mockedDockerManager.cleanup).toHaveBeenCalled();
    });
  });

  describe('performCleanup signal parameter', () => {
    it('logs signal name when cleanup is triggered with a signal', async () => {
      let capturedSignalHandlers: Parameters<typeof mockedSignalHandler.registerSignalHandlers>[0] | undefined;
      mockedSignalHandler.registerSignalHandlers.mockImplementation((opts) => {
        capturedSignalHandlers = opts;
      });
      mockedCliWorkflow.runMainWorkflow.mockResolvedValue(0);
      const action = createMainAction(getOptionValueSource);
      await action(['echo hi'], {});

      expect(capturedSignalHandlers).toBeDefined();
      mockedLogger.info.mockClear();
      await capturedSignalHandlers!.performCleanup('SIGINT');
      expect(mockedLogger.info).toHaveBeenCalledWith('Received SIGINT, cleaning up...');
    });
  });

  describe('onContainersStarted and onHostIptablesSetup callbacks', () => {
    it('getContainersStarted returns true after onContainersStarted is called', async () => {
      let capturedOpts: Parameters<typeof mockedSignalHandler.registerSignalHandlers>[0] | undefined;
      mockedSignalHandler.registerSignalHandlers.mockImplementation((opts) => {
        capturedOpts = opts;
      });
      mockedCliWorkflow.runMainWorkflow.mockImplementation(
        async (_config, _deps, callbacks) => {
          callbacks.onContainersStarted?.();
          return 0;
        }
      );

      const action = createMainAction(getOptionValueSource);
      await action(['echo hi'], {});

      // After onContainersStarted is called, the flag should be true
      expect(capturedOpts!.getContainersStarted()).toBe(true);
    });
  });

  describe('fatal error cleanup after containers started', () => {
    it('preserves the routing exit code through an infrastructure readiness error', async () => {
      const routingFailure = new RoutingFailureExitError('Model routing selection timed out');
      const readinessFailure = Object.assign(
        new Error('Model routing selection timed out'),
        { cause: routingFailure },
      );
      mockedCliWorkflow.runMainWorkflow.mockRejectedValueOnce(readinessFailure);

      const action = createMainAction(getOptionValueSource);
      await action(['echo hi'], {});

      expect(processExitSpy).toHaveBeenCalledWith(78);
    });

    it('does not repeat cleanup and keeps exit 78 when routing fails after the workflow cleaned up', async () => {
      mockedCliWorkflow.runMainWorkflow.mockImplementation(
        async (_config, _deps, callbacks) => {
          callbacks.onContainersStarted?.();
          await callbacks.performCleanup();
          throw new RoutingFailureExitError('Model routing failed (provider_unavailable): Routed execution failed');
        }
      );
      mockedDockerManager.stopContainers.mockResolvedValue(undefined);
      mockedDockerManager.cleanup.mockResolvedValue(undefined);

      const action = createMainAction(getOptionValueSource);
      await action(['echo hi'], {});

      expect(mockedDockerManager.stopContainers).toHaveBeenCalledTimes(1);
      expect(processExitSpy).toHaveBeenCalledWith(78);
    });

    it('keeps exit 78 when cleanup after a routing failure throws', async () => {
      mockedCliWorkflow.runMainWorkflow.mockImplementation(
        async (_config, _deps, callbacks) => {
          callbacks.onContainersStarted?.();
          throw new RoutingFailureExitError('Model routing selection timed out');
        }
      );
      mockedDockerManager.stopContainers.mockRejectedValueOnce(new Error('spawn docker ENOENT'));

      const action = createMainAction(getOptionValueSource);
      await action(['echo hi'], {});

      expect(mockedLogger.warn).toHaveBeenCalledWith('Cleanup after a fatal error failed.', expect.any(Error));
      expect(processExitSpy).toHaveBeenCalledWith(78);
    });

    it('stops containers during cleanup when workflow fails after startup callbacks', async () => {
      mockedCliWorkflow.runMainWorkflow.mockImplementation(
        async (_config, _deps, callbacks) => {
          callbacks.onHostIptablesSetup?.();
          callbacks.onContainersStarted?.();
          throw new Error('signal test');
        }
      );
      mockedDockerManager.stopContainers.mockResolvedValue(undefined);
      mockedDockerManager.cleanup.mockResolvedValue(undefined);

      const action = createMainAction(getOptionValueSource);
      await expect(action(['echo hi'], {})).rejects.toThrow('process.exit: 1');

      // Verify containers were stopped as part of cleanup
      expect(mockedDockerManager.stopContainers).toHaveBeenCalled();
    });
  });

  describe('cleanup phase modules', () => {
    it('reports an external diagnostics failure without attempting further backend cleanup', async () => {
      const failure = new Error('backend diagnostics failed');
      const backend = {
        runtime: 'cloud-hypervisor',
        preflight: jest.fn(), start: jest.fn(), exec: jest.fn(),
        collectDiagnostics: jest.fn().mockRejectedValue(failure),
        stop: jest.fn(), preserve: jest.fn(),
      };

      await expect(cleanupExternalRuntime(
        { ...MAIN_ACTION_STUB_CONFIG, diagnosticLogs: true, keepContainers: true },
        backend,
      )).resolves.toEqual({ error: failure });

      expect(backend.preserve).not.toHaveBeenCalled();
      expect(backend.stop).not.toHaveBeenCalled();
      expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
    });

    it('marks a non-Docker delegation failure incomplete and continues broker shutdown', async () => {
      const audit = { complete: true };
      jest.mocked(dynamicDelegation.stopEnclaveDynamicDelegation)
        .mockRejectedValueOnce(new Error('delegation shutdown failed'));

      await shutdownEnclaves(MAIN_ACTION_STUB_CONFIG, true, false, audit);

      expect(audit.complete).toBe(false);
      expect(mockedEnclaveGateway.shutdownEnclaveGateway).toHaveBeenCalledTimes(1);
      expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle).not.toHaveBeenCalled();
      expect(mockedDockerManager.preserveIptablesAudit).not.toHaveBeenCalled();
    });

    it('separates protected audit recovery from incomplete-marker publication', () => {
      const config = makeEnclaveConfig({});
      const audit = { complete: true };
      mockedDockerManager.preserveIptablesAudit.mockReturnValueOnce(false);

      expect(preserveEnclaveAudit(config, audit)).toBeUndefined();
      expect(audit.complete).toBe(false);
      expect(mockOpenSync).not.toHaveBeenCalled();

      markIncompleteEnclaveAudit(config, audit);

      expect(mockOpenSync).toHaveBeenCalledWith(
        expect.stringContaining('enclave-audit-incomplete.txt'),
        expect.any(Number),
        0o600,
      );
      expect(mockedDockerManager.stopContainers).not.toHaveBeenCalled();
    });

    it('tears down enclave state after containers and iptables but before directory cleanup', async () => {
      await teardownInfrastructure(makeEnclaveConfig({}), true, () => true, true);

      const stopDocker = jest.mocked(dockerHostLifecycle.stopDockerEnclaveLifecycle);
      expect(mockedDockerManager.stopContainers.mock.invocationCallOrder[0])
        .toBeLessThan(mockedHostIptables.cleanupHostIptables.mock.invocationCallOrder[0]);
      expect(mockedHostIptables.cleanupHostIptables.mock.invocationCallOrder[0])
        .toBeLessThan(stopDocker.mock.invocationCallOrder[0]);
      expect(stopDocker.mock.invocationCallOrder[0])
        .toBeLessThan(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle.mock.invocationCallOrder[0]);
      expect(mockedEnclaveHostLifecycle.stopCloudHypervisorEnclaveLifecycle.mock.invocationCallOrder[0])
        .toBeLessThan(mockedDockerManager.cleanup.mock.invocationCallOrder[0]);
    });
  });

  describe('extracted helper functions', () => {
    it('buildCleanupFn runs cleanup using provided state getters', async () => {
      const performCleanup = buildCleanupFn(
        MAIN_ACTION_STUB_CONFIG,
        () => true,
        () => true,
      );

      await performCleanup();

      expect(mockedDockerManager.preserveIptablesAudit).toHaveBeenCalledWith(
        MAIN_ACTION_STUB_CONFIG.workDir,
        MAIN_ACTION_STUB_CONFIG.auditDir
      );
      expect(mockedEnclaveGateway.shutdownEnclaveGateway).toHaveBeenCalledWith(
        MAIN_ACTION_STUB_CONFIG
      );
      expect(
        mockedEnclaveGateway.shutdownEnclaveGateway.mock.invocationCallOrder[0]
      ).toBeLessThan(
        mockedDockerManager.preserveIptablesAudit.mock.invocationCallOrder[0]
      );
      expect(mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway)
        .toHaveBeenCalledWith(MAIN_ACTION_STUB_CONFIG);
      expect(
        mockedDockerManager.preserveIptablesAudit.mock.invocationCallOrder[0]
      ).toBeLessThan(
        mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway.mock.invocationCallOrder[0]
      );
      expect(
        mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway.mock.invocationCallOrder[0]
      ).toBeLessThan(
        mockedDockerManager.stopContainers.mock.invocationCallOrder[0]
      );
      expect(mockedDockerManager.stopContainers).toHaveBeenCalledWith(
        MAIN_ACTION_STUB_CONFIG.workDir,
        MAIN_ACTION_STUB_CONFIG.keepContainers,
        {
          routerLogsDir: undefined,
          networkIsolation: MAIN_ACTION_STUB_CONFIG.networkIsolation,
          topologyAttach: MAIN_ACTION_STUB_CONFIG.topologyAttach,
        },
      );
      expect(mockedHostIptables.cleanupHostIptables).toHaveBeenCalled();
      expect(mockedDockerManager.cleanup).toHaveBeenCalled();
    });

    it.each([
      ['the work directory', undefined, '/synthetic/awf-test/router-logs'],
      ['proxyLogsDir', '/tmp/custom-logs', '/tmp/custom-logs/router-logs'],
    ])('buildCleanupFn saves the router logs under %s when the run has a router', async (
      _where, proxyLogsDir, routerLogsDir,
    ) => {
      const config = {
        ...MAIN_ACTION_STUB_CONFIG,
        proxyLogsDir,
        experimentalModelRouting: true,
        modelRouting: { objective: { goal: 'cost', mode: 'balanced' }, task: { conversationFile: '/c.json' } },
        modelRoutingBootstrap: { root: '/synthetic/routing' },
      } as unknown as import('../types').WrapperConfig;

      await testHelpers.buildCleanupFn(config, () => true, () => true)();

      expect(mockedDockerManager.stopContainers).toHaveBeenCalledWith(
        config.workDir, false, {
          routerLogsDir,
          networkIsolation: config.networkIsolation,
          topologyAttach: config.topologyAttach,
        },
      );
    });

    it('passes topology peers to teardown after partial startup', async () => {
      const config = {
        ...MAIN_ACTION_STUB_CONFIG,
        networkIsolation: true,
        topologyAttach: ['awmg-mcpg', 'missing-peer'],
      };

      await buildCleanupFn(config, () => true, () => false)();

      expect(mockedDockerManager.stopContainers).toHaveBeenCalledWith(
        config.workDir, config.keepContainers, {
          routerLogsDir: undefined,
          networkIsolation: true,
          topologyAttach: ['awmg-mcpg', 'missing-peer'],
        },
      );
    });

    it('buildCleanupFn tears down only once across repeated calls', async () => {
      const performCleanup = buildCleanupFn(
        MAIN_ACTION_STUB_CONFIG,
        () => true,
        () => true,
      );

      await Promise.all([performCleanup(), performCleanup('SIGTERM')]);
      await performCleanup();

      expect(mockedDockerManager.stopContainers).toHaveBeenCalledTimes(1);
      expect(mockedHostIptables.cleanupHostIptables).toHaveBeenCalledTimes(1);
      expect(mockedDockerManager.cleanup).toHaveBeenCalledTimes(1);
    });

    it('shares a rejected cleanup promise without repeating teardown', async () => {
      const failure = new Error('container teardown failed');
      mockedDockerManager.stopContainers.mockRejectedValueOnce(failure);
      const performCleanup = buildCleanupFn(MAIN_ACTION_STUB_CONFIG, () => true, () => true);
      const firstRun = performCleanup();

      expect(performCleanup('SIGTERM')).toBe(firstRun);
      await expect(firstRun).rejects.toBe(failure);
      await expect(performCleanup()).rejects.toBe(failure);
      expect(mockedDockerManager.stopContainers).toHaveBeenCalledTimes(1);
      expect(mockedHostIptables.cleanupHostIptables).not.toHaveBeenCalled();
    });

    it('marks a failed peer disconnect incomplete before stopping containers', async () => {
      const failure = new Error('peer disconnect failed');
      mockedEnclaveGithubGateway.disconnectEnclaveGithubGateway.mockRejectedValueOnce(failure);

      await buildCleanupFn(makeEnclaveConfig({}), () => true, () => false)();

      expect(mockedLogger.warn).toHaveBeenCalledWith(
        'Compiler-owned shared MCP gateway could not be disconnected cleanly.',
        failure,
      );
      expect(mockOpenSync).toHaveBeenCalledWith(
        expect.stringContaining('enclave-audit-incomplete.txt'),
        expect.any(Number),
        0o600,
      );
      expect(mockOpenSync.mock.invocationCallOrder[0])
        .toBeLessThan(mockedDockerManager.stopContainers.mock.invocationCallOrder[0]);
    });

    it('preserves audits after an enclave drain failure', async () => {
      mockedEnclaveGateway.shutdownEnclaveGateway.mockRejectedValueOnce(
        new Error('drain failed: Bearer SECRET repository seed')
      );
      const config = {
        ...MAIN_ACTION_STUB_CONFIG,
        enclaves: normalizeEnclavesConfig([
          { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
        ]),
      };
      const performCleanup = testHelpers.buildCleanupFn(
        config,
        () => true,
        () => false,
      );

      await performCleanup();

      expect(mockedLogger.warn).toHaveBeenCalledWith(
        'Enclave gateway did not complete graceful shutdown; preserved enclave audit is marked incomplete.',
      );
      expect(JSON.stringify(mockedLogger.warn.mock.calls)).not.toContain('SECRET');
      expect(captureEnclaveStartupDiagnostics).toHaveBeenCalledWith(
        config.workDir, config.proxyLogsDir, 'shutdown-failure',
      );
      expect(jest.mocked(captureEnclaveStartupDiagnostics).mock.invocationCallOrder[0])
        .toBeLessThan(mockedDockerManager.stopContainers.mock.invocationCallOrder[0]);
      expect(mockedDockerManager.preserveIptablesAudit).toHaveBeenCalled();
      expect(mockedDockerManager.stopContainers).toHaveBeenCalled();
    });

    it('marks the protected audit incomplete when preservation fails', async () => {
      mockedDockerManager.preserveIptablesAudit.mockReturnValueOnce(false);
      const config = makeEnclaveConfig({
        agent: {
          enabled: true,
          github: { cli: 'issues-read-v1' },
        },
      });
      const performCleanup = testHelpers.buildCleanupFn(
        config,
        () => true,
        () => false,
      );

      await performCleanup();

      expect(mockedLogger.warn).toHaveBeenCalledWith(
        'One or more protected enclave audit artifacts could not be preserved.'
      );
      expect(mockOpenSync).toHaveBeenCalledWith(
        expect.stringContaining('enclave-audit-incomplete.txt'),
        expect.any(Number),
        0o600,
      );
      expect(mockWriteFileSync).toHaveBeenCalledWith(
        42,
        expect.stringContaining('protected audit preservation'),
        { encoding: 'utf8' },
      );
      expect(mockFchmodSync).toHaveBeenLastCalledWith(42, 0o644);
    });

    it('warns when the incomplete audit marker cannot be written', async () => {
      mockedDockerManager.preserveIptablesAudit.mockReturnValueOnce(false);
      mockOpenSync.mockImplementationOnce(() => {
        throw new Error('marker write failed');
      });
      const config = makeEnclaveConfig({
        agent: {
          enabled: true,
          github: { cli: 'issues-read-v1' },
        },
      });
      const performCleanup = testHelpers.buildCleanupFn(
        config,
        () => true,
        () => false,
      );

      await performCleanup();

      expect(mockedLogger.warn).toHaveBeenCalledWith(
        'Failed to write the incomplete enclave audit marker.',
        expect.objectContaining({ message: 'marker write failed' }),
      );
      expect(mockedDockerManager.stopContainers).toHaveBeenCalled();
    });
  });
});
