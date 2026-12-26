import type { WrapperConfig } from '../types';
import { config, createBackend, harness, useHostEligibilityMock } from './runtime-backend.test-utils';

describe('Cloud Hypervisor runtime backend', () => {
  useHostEligibilityMock();

  describe('diagnostics and cleanup', () => {
    it('marks itself stopped after a successful internal cleanup on startup failure, so a later stop() call is a no-op', async () => {
      // Regression test: main-action.ts's cleanup handler unconditionally
      // calls backend.stop() again after any startup failure. Without
      // marking `stopped` after the internal cleanup here already
      // succeeded, that second call re-invoked manager.stop() a second
      // time -- harmless on its own (network/cgroup are already cleared),
      // but wasteful and a source of confusion when diagnosing failures.
      const { manager, deps } = harness();
      manager.execute.mockReset().mockImplementation(async (request) => ({
        requestId: request.requestId,
        exitCode: request.requestId.startsWith('probe-network-ready-') ? 0 : 41,
        signal: null,
        timedOut: false,
      }));
      const backend = createBackend(config(), deps);

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow(/connectivity probe failed/);
      expect(manager.stop).toHaveBeenCalledTimes(3);

      await backend.stop();
      expect(manager.stop).toHaveBeenCalledTimes(3);
    });

    it('collects diagnostics at most once even if called again after teardown, avoiding a clobbered snapshot', async () => {
      // Regression test: main-action.ts's cleanup handler unconditionally
      // calls backend.collectDiagnostics() during shutdown, regardless of
      // whether start()'s own failure path already collected diagnostics
      // via the beforeCleanup hook (before stop() tore down the
      // network/cgroup/run directory). A second, post-teardown call would
      // overwrite that earlier, more useful snapshot with an
      // empty/unavailable one -- discovered via live-KVM validation
      // (network-diagnostics.txt regressed to "network namespace not set
      // up" after a redundant second collectDiagnostics() call).
      const { manager, deps } = harness();
      manager.execute.mockReset().mockImplementation(async (request) => ({
        requestId: request.requestId,
        exitCode: request.requestId.startsWith('probe-network-ready-') ? 0 : 41,
        signal: null,
        timedOut: false,
      }));
      manager.stop.mockImplementation(async (options?: { beforeCleanup?: () => Promise<void> }) => {
        await options?.beforeCleanup?.();
      });
      const backend = createBackend(
        config({ diagnosticLogs: true } as Partial<WrapperConfig>),
        deps,
      );

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow(/connectivity probe failed/);
      expect(manager.collectDiagnostics).toHaveBeenCalledTimes(3);

      // Simulates main-action.ts's cleanup handler calling this again.
      await backend.collectDiagnostics();
      expect(manager.collectDiagnostics).toHaveBeenCalledTimes(3);
    });

    it('passes a beforeCleanup diagnostics hook to stop() on a startup failure, when --diagnostic-logs is set', async () => {
      // Regression test: manager.stop() deletes the private run directory
      // (including the guest serial console log) as its final step, but
      // Cloud Hypervisor also does not flush buffered guest serial console
      // output until its process actually exits. So collectDiagnostics()
      // must run as a hook *inside* stop() — after process termination is
      // confirmed (flushing buffers) but before the run directory is
      // removed — rather than either before or after stop() entirely.
      // Discovered via live-KVM validation: a guest boot failure produced
      // completely empty diagnostics artifacts when collected too early.
      const { manager, deps } = harness();
      const order: string[] = [];
      manager.collectDiagnostics.mockImplementation(async () => {
        order.push('collect-diagnostics');
      });
      manager.stop.mockImplementation(async (options?: { beforeCleanup?: () => Promise<void> }) => {
        order.push('stop-process-terminated');
        await options?.beforeCleanup?.();
        order.push('stop-directory-removed');
      });
      manager.startInstance.mockRejectedValue(new Error('guest disconnected before readiness'));
      const backend = createBackend(
        config({ diagnosticLogs: true } as Partial<WrapperConfig>),
        deps,
      );

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow('guest disconnected before readiness');
      expect(manager.collectDiagnostics).toHaveBeenCalledTimes(1);
      expect(manager.stop).toHaveBeenCalledTimes(1);
      expect(manager.stop).toHaveBeenCalledWith(
        expect.objectContaining({ beforeCleanup: expect.any(Function) }),
      );
      expect(order).toEqual(['stop-process-terminated', 'collect-diagnostics', 'stop-directory-removed']);
    });

    it('preserves boot-attempt diagnostics even when --diagnostic-logs is unset', async () => {
      const { manager, deps } = harness();
      manager.startInstance.mockRejectedValue(new Error('guest disconnected before readiness'));
      const backend = createBackend(
        config({ diagnosticLogs: false } as Partial<WrapperConfig>),
        deps,
      );

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow('guest disconnected before readiness');
      expect(manager.collectDiagnostics).toHaveBeenCalledWith(
        '/tmp/awf/diagnostics/cloud-hypervisor/boot-attempt-1',
      );
      expect(manager.stop).toHaveBeenCalledTimes(1);
      expect(manager.stop).toHaveBeenCalledWith(
        expect.objectContaining({ beforeCleanup: expect.any(Function) }),
      );
    });

    it('surfaces the original startup error even if pre-cleanup diagnostics collection itself fails', async () => {
      const { manager, deps } = harness();
      manager.collectDiagnostics.mockRejectedValue(new Error('diagnostics write failed'));
      manager.stop.mockImplementation(async (options?: { beforeCleanup?: () => Promise<void> }) => {
        await options?.beforeCleanup?.();
      });
      manager.startInstance.mockRejectedValue(new Error('guest disconnected before readiness'));
      const backend = createBackend(
        config({ diagnosticLogs: true } as Partial<WrapperConfig>),
        deps,
      );

      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow('guest disconnected before readiness');
      expect(manager.stop).toHaveBeenCalledTimes(1);
    });

    it('fails closed when manager readiness or startup cleanup is unavailable', async () => {
      const missingIp = harness();
      Reflect.set(missingIp.manager, 'guestIp', undefined);
      const backend = createBackend(config(), missingIp.deps);
      await expect(backend.start('/tmp/awf', ['github.com']))
        .rejects.toThrow(/did not expose the configured guest network plan/);
      expect(missingIp.manager.stop).toHaveBeenCalledTimes(1);

      const dualFailure = harness();
      dualFailure.manager.start.mockRejectedValue('VMM configuration failed');
      dualFailure.manager.stop.mockRejectedValue('cleanup failed');
      const failing = createBackend(config(), dualFailure.deps);
      await expect(failing.start('/tmp/awf', ['github.com'])).rejects.toMatchObject({
        message: expect.stringContaining('VMM configuration failed'),
        cause: 'VMM configuration failed',
        cleanupCause: 'cleanup failed',
      });
    });

  });
});
