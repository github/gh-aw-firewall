import { withInputPreflight } from '../input-preflight';
import { config, createBackend, harness, useHostEligibilityMock } from './runtime-backend.test-utils';

type ExecutionResult = {
  requestId: string;
  exitCode: number;
  signal: null;
  timedOut: boolean;
};

function mockNetworkReadyProbeSequence(
  manager: ReturnType<typeof harness>['manager'],
): (value: ExecutionResult) => void {
  let resolveExecution!: (value: ExecutionResult) => void;
  manager.execute
    .mockReset()
    .mockResolvedValueOnce({
      requestId: 'network-ready',
      exitCode: 0,
      signal: null,
      timedOut: false,
    })
    .mockResolvedValueOnce({
      requestId: 'probe',
      exitCode: 0,
      signal: null,
      timedOut: false,
    })
    .mockReturnValueOnce(new Promise((resolve) => {
      resolveExecution = resolve;
    }));
  return resolveExecution;
}

describe('Cloud Hypervisor runtime backend', () => {
  useHostEligibilityMock();

  describe('execution and cancellation', () => {
    it('cancels the selected-harness probe before cleanup without entering the agent command', async () => {
      const { manager, deps } = harness();
      const backend = createBackend(config(), deps);
      await backend.start('/tmp/awf', []);
      let finish!: (result: ExecutionResult) => void;
      manager.execute.mockReset().mockImplementationOnce(() => new Promise<ExecutionResult>(resolve => {
        finish = resolve;
      }));
      manager.cancel.mockImplementationOnce(async () => {
        finish({ requestId: 'harness', exitCode: 143, signal: null, timedOut: false });
      });
      const probe = backend.probeHarness!('probe');
      await backend.stop();
      await expect(probe).resolves.toMatchObject({ stdout: '', exitCode: 143, timedOut: false });
      expect(manager.cancel).toHaveBeenCalledWith('AWF cleanup', expect.stringMatching(/^harness-/));
      expect(manager.execute).toHaveBeenCalledTimes(1);
      expect(manager.stop).toHaveBeenCalledWith({ preserve: false });
      expect(deps.removeArtifactSnapshot).toHaveBeenCalledWith('/snapshot');
      await expect(backend.exec('/tmp/awf', [])).rejects.toThrow('not ready');
    });

    it('passes input preflight to the guest execution request under the workload identity', async () => {
      const backendConfig = config({ inputDirs: ['/workspace/inputs'] });
      const { deps, manager } = harness();
      const backend = createBackend(backendConfig, deps);
      await backend.start('/tmp/awf', ['github.com']);
      await backend.exec('/tmp/awf', ['github.com']);
      expect(manager.execute).toHaveBeenNthCalledWith(3, expect.objectContaining({
        argv: ['/bin/sh', '-lc', withInputPreflight(backendConfig.agentCommand, backendConfig.inputDirs)],
        uid: 1000,
        gid: 1000,
      }));
      await backend.stop();
    });

    it('keeps the request cancellable and defers audit while the last stdin write drains', async () => {
      const { manager, deps, stdin } = harness();
      let releaseWrite!: () => void;
      manager.writeStdin.mockReturnValueOnce(new Promise<void>((resolve) => {
        releaseWrite = resolve;
      }));
      const backend = createBackend(config({ auditDir: '/tmp/audit' }), deps);
      await backend.start('/tmp/awf', ['github.com']);
      const execution = backend.exec('/tmp/awf', ['github.com']);
      stdin.write('input');
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(stdin.listenerCount('data')).toBe(0);
      expect(stdin.listenerCount('end')).toBe(0);
      expect(manager.collectGuestOutputAudit).not.toHaveBeenCalled();
      await backend.stop();
      expect(manager.cancel).toHaveBeenCalledWith('AWF cleanup', manager.writeStdin.mock.calls[0][1]);

      releaseWrite();
      await expect(execution).resolves.toEqual({ exitCode: 23, outcome: 'exited' });
      expect(manager.collectGuestOutputAudit).toHaveBeenCalledTimes(1);
    });

    it('serializes stdin chunks before sending EOF', async () => {
      const { manager, deps, stdin } = harness();
      let releaseFirstWrite!: () => void;
      const resolveExecution = mockNetworkReadyProbeSequence(manager);
      manager.writeStdin.mockImplementationOnce(() => new Promise<void>((resolve) => {
        releaseFirstWrite = resolve;
      }));
      const backend = createBackend(config(), deps);
      await backend.start('/tmp/awf', ['github.com']);
      const execution = backend.exec('/tmp/awf', ['github.com']);
      stdin.write(Buffer.alloc(70_000, 1));
      stdin.end('second');
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(manager.endStdin).not.toHaveBeenCalled();
      releaseFirstWrite();
      await new Promise<void>((resolve) => setImmediate(resolve));
      resolveExecution({
        requestId: 'agent',
        exitCode: 0,
        signal: null,
        timedOut: false,
      });
      await execution;
      expect(manager.writeStdin.mock.invocationCallOrder[0])
        .toBeLessThan(manager.writeStdin.mock.invocationCallOrder[1]);
      expect(manager.writeStdin.mock.invocationCallOrder[1])
        .toBeLessThan(manager.endStdin.mock.invocationCallOrder[0]);
    });

    it('does not retry a failed wrapped command after execution starts', async () => {
      const { deps, stdin } = harness();
      const backend = createBackend(config(), deps);
      await backend.start('/tmp/awf', ['github.com']);

      const execution = backend.exec('/tmp/awf', ['github.com']);
      stdin.end();

      await expect(execution).resolves.toEqual({ exitCode: 23, outcome: 'exited' });
      expect(deps.createManager).toHaveBeenCalledTimes(1);
      expect(deps.sleep).not.toHaveBeenCalled();
    });

    it('rejects execution before readiness and unsupported TTY execution', async () => {
      const cold = harness();
      await expect(createBackend(config(), cold.deps).exec(
        '/tmp/awf',
        ['github.com'],
      )).rejects.toThrow(/microVM is not ready/);

      const ttyHarness = harness();
      const ttyConfig = config();
      const ttyBackend = createBackend(ttyConfig, ttyHarness.deps);
      await ttyBackend.start('/tmp/awf', ['github.com']);
      ttyConfig.tty = true;
      await expect(ttyBackend.exec('/tmp/awf', ['github.com']))
        .rejects.toThrow(/does not support TTY execution/);
      await ttyBackend.stop();
    });

    it('preserves a stopped VM once and logs retained artifacts', async () => {
      const { manager, deps } = harness();
      const backend = createBackend(config(), deps);
      await backend.start('/tmp/awf', ['github.com']);

      await backend.preserve();
      await backend.preserve();
      await backend.collectDiagnostics();

      expect(manager.stop).toHaveBeenCalledWith({ preserve: true });
      expect(manager.stop).toHaveBeenCalledTimes(1);
      expect(deps.removeArtifactSnapshot).not.toHaveBeenCalled();
      expect(deps.logger.info).toHaveBeenCalledWith(
        '[cloud-hypervisor] Preserved network namespace: awfvm-test',
      );
      expect(deps.logger.info).toHaveBeenCalledWith(
        '[cloud-hypervisor] Preserved trusted artifacts: /snapshot',
      );
    });

    it('stops the in-flight microVM when cleanup races an unfinished boot', async () => {
      const { manager, deps } = harness();
      let releaseBoot!: () => void;
      manager.startInstance.mockImplementationOnce(
        () => new Promise<void>((resolve) => { releaseBoot = () => resolve(); }),
      );
      const backend = createBackend(config(), deps);
      const startup = backend.start('/tmp/awf', ['github.com']);
      while (manager.startInstance.mock.calls.length === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }

      await backend.stop();
      expect(manager.stop).toHaveBeenCalledWith({ preserve: false });
      expect(deps.removeArtifactSnapshot).toHaveBeenCalledWith('/snapshot');

      releaseBoot();
      await expect(startup).rejects.toThrow(/aborted by shutdown/);
      expect(manager.stop).toHaveBeenCalledTimes(1);
    });

    it.each(['stop', 'preserve'] as const)(
      'launches the guest before a queued %s can start teardown',
      async (operation) => {
        const { manager, deps, order } = harness();
        const backend = createBackend(config(), deps);
        let releaseShutdown!: () => void;
        let shutdownStarted!: () => void;
        const started = new Promise<void>((resolve) => { shutdownStarted = resolve; });
        const pendingShutdown = new Promise<void>((resolve) => { releaseShutdown = resolve; });
        let shutdown: Promise<void> | undefined;
        Object.defineProperty(manager, 'guestInterfaceName', {
          get: () => {
            queueMicrotask(() => {
              shutdown = operation === 'stop' ? backend.stop() : backend.preserve();
              shutdownStarted();
            });
            return 'eth0';
          },
        });
        manager.startInstance.mockImplementationOnce(async () => {
          order.push('vm-start');
          if (shutdown) throw new Error('guest launched during teardown');
        });
        manager.stop.mockImplementation(async () => {
          order.push('vm-stop');
          await pendingShutdown;
        });

        const startup = backend.start('/tmp/awf', ['github.com']);
        const result = startup.then(() => undefined, (error: unknown) => error);
        await started;
        expect(order).toEqual(expect.arrayContaining(['vm-start', 'vm-stop']));
        expect(order.indexOf('vm-start')).toBeLessThan(order.indexOf('vm-stop'));
        releaseShutdown();
        await shutdown;
        expect(await result).toEqual(expect.objectContaining({
          message: expect.stringMatching(/aborted by shutdown/),
        }));
        expect(manager.stop).toHaveBeenCalledTimes(1);
        expect(manager.stop).toHaveBeenCalledWith({ preserve: operation === 'preserve' });
      },
    );

    it('cancels an active guest command before stopping', async () => {
      const { manager, deps } = harness();
      const resolveExecution = mockNetworkReadyProbeSequence(manager);
      manager.cancel.mockImplementationOnce(async () => {
        resolveExecution({
          requestId: 'agent',
          exitCode: 130,
          signal: null,
          timedOut: false,
        });
      });
      const backend = createBackend(config(), deps);
      await backend.start('/tmp/awf', ['github.com']);
      const execution = backend.exec('/tmp/awf', ['github.com']);

      await backend.stop();
      await expect(execution).resolves.toEqual({ exitCode: 130, outcome: 'cancelled' });
      await backend.stop();
      expect(manager.cancel).toHaveBeenCalledWith(
        'AWF cleanup',
        expect.stringMatching(/^agent-/),
      );
      expect(manager.stop).toHaveBeenCalledWith({ preserve: false });
      expect(deps.removeArtifactSnapshot).toHaveBeenCalledWith('/snapshot');
    });

    it('cancels after stdin forwarding failure without changing command output', async () => {
      const { manager, deps, stdin } = harness();
      manager.writeStdin.mockRejectedValueOnce(new Error('closed stdin'));
      const backend = createBackend(config(), deps);
      await backend.start('/tmp/awf', ['github.com']);
      const execution = backend.exec('/tmp/awf', ['github.com']);
      stdin.write('input');
      await new Promise<void>((resolve) => setImmediate(resolve));

      await expect(execution).resolves.toEqual({ exitCode: 23, outcome: 'exited' });
      expect(deps.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('stdin forwarding failed'),
      );
      expect(manager.cancel).toHaveBeenCalledWith(
        'stdin forwarding failure',
        expect.stringMatching(/^agent-/),
      );
      await backend.stop();
    });

    it('propagates timed_out only on authoritative host timeout and not on guest-only timeout or bare exit 124', async () => {
      const { manager, deps, stdin } = harness();
      const backend = createBackend(config(), deps);
      await backend.start('/tmp/awf', ['github.com']);
      manager.execute
        .mockReset()
        .mockResolvedValueOnce({
          requestId: 'agent-1', exitCode: 124, signal: null, timedOut: true, hostTimedOut: true,
        })
        .mockResolvedValueOnce({
          requestId: 'agent-2', exitCode: 124, signal: null, timedOut: true, hostTimedOut: false,
        })
        .mockResolvedValueOnce({
          requestId: 'agent-3', exitCode: 124, signal: null, timedOut: false,
        });
      stdin.end();

      await expect(backend.exec('/tmp/awf', ['github.com'], undefined, 5))
        .resolves.toEqual({ exitCode: 124, outcome: 'timed_out' });
      await expect(backend.exec('/tmp/awf', ['github.com'], undefined, 5))
        .resolves.toEqual({ exitCode: 124, outcome: 'exited' });
      await expect(backend.exec('/tmp/awf', ['github.com'], undefined, 5))
        .resolves.toEqual({ exitCode: 124, outcome: 'exited' });
      await backend.stop();
    });

  });
});
