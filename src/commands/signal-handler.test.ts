import { registerSignalHandlers } from './signal-handler';
import { flushPromises, createSignalHandlerTestHarness } from './signal-handler.test-utils';

type SignalHandlerDependencies = Parameters<typeof registerSignalHandlers>[0];

describe('registerSignalHandlers', () => {
  const harness = createSignalHandlerTestHarness();

  async function runSignalScenario({
    signal,
    containersStarted,
    keepContainers,
    fastKillRejects = false,
  }: {
    signal: 'SIGINT' | 'SIGTERM';
    containersStarted: boolean;
    keepContainers: boolean;
    fastKillRejects?: boolean;
  }): Promise<{ fastKill: jest.Mock; performCleanup: jest.Mock; cleanupRouting: jest.Mock }> {
    const fastKill = fastKillRejects
      ? jest.fn().mockRejectedValue(new Error('kill failed'))
      : jest.fn().mockResolvedValue(undefined);
    const performCleanup = jest.fn().mockResolvedValue(undefined);
    const cleanupRouting = jest.fn();

    const deps: SignalHandlerDependencies = {
      getContainersStarted: () => containersStarted,
      keepContainers,
      fastKillAgentContainer: fastKill,
      performCleanup,
      cleanupRouting,
    };

    registerSignalHandlers(deps);
    harness.handlers[signal]();
    await flushPromises();

    return { fastKill, performCleanup, cleanupRouting };
  }

  it('registers SIGINT and SIGTERM handlers', () => {
    const deps: SignalHandlerDependencies = {
      getContainersStarted: () => false,
      keepContainers: false,
      fastKillAgentContainer: jest.fn().mockResolvedValue(undefined),
      performCleanup: jest.fn().mockResolvedValue(undefined),
      cleanupRouting: jest.fn(),
    };

    registerSignalHandlers(deps);

    expect(harness.processOnSpy).toHaveBeenCalledWith('SIGINT', expect.any(Function));
    expect(harness.processOnSpy).toHaveBeenCalledWith('SIGTERM', expect.any(Function));
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'fast-kills agent container on %s when containers are started and keepContainers is false',
    async (signal, exitCode) => {
      const { fastKill, performCleanup } = await runSignalScenario({
        signal,
        containersStarted: true,
        keepContainers: false,
      });

      expect(fastKill).toHaveBeenCalled();
      expect(performCleanup).toHaveBeenCalledWith(signal);
      expect(harness.processExitSpy).toHaveBeenCalledWith(exitCode);
    }
  );

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'cleans private routing state on %s',
    async signal => {
      const { cleanupRouting } = await runSignalScenario({
        signal,
        containersStarted: true,
        keepContainers: false,
      });

      expect(cleanupRouting).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)(
    'does not exit on %s until cleanup has fully completed',
    async (signal, exitCode) => {
      const events: string[] = [];
      let releaseCleanup!: () => void;
      const performCleanup = jest.fn(() => new Promise<void>(resolve => {
        releaseCleanup = () => {
          events.push('cleanup-finished');
          resolve();
        };
      }));
      harness.processExitSpy.mockImplementation(() => {
        events.push('exit');
        return undefined as never;
      });

      registerSignalHandlers({
        getContainersStarted: () => false,
        keepContainers: false,
        fastKillAgentContainer: jest.fn().mockResolvedValue(undefined),
        performCleanup,
        cleanupRouting: jest.fn(),
      });

      harness.handlers[signal]();
      await flushPromises();

      expect(performCleanup).toHaveBeenCalledWith(signal);
      expect(harness.processExitSpy).not.toHaveBeenCalled();

      releaseCleanup();
      await flushPromises();

      expect(events).toEqual(['cleanup-finished', 'exit']);
      expect(harness.processExitSpy).toHaveBeenCalledWith(exitCode);
    },
  );

  it('exits with the signal status when routing cleanup fails', async () => {
    registerSignalHandlers({
      getContainersStarted: () => false,
      keepContainers: false,
      fastKillAgentContainer: jest.fn().mockResolvedValue(undefined),
      performCleanup: jest.fn().mockResolvedValue(undefined),
      cleanupRouting: jest.fn(() => { throw new Error('cleanup failed'); }),
    });

    harness.handlers.SIGTERM();
    await flushPromises();

    expect(harness.processExitSpy).toHaveBeenCalledWith(143);
  });

  it('skips fast-kill on SIGINT when containers are not started', async () => {
    const { fastKill, performCleanup } = await runSignalScenario({
      signal: 'SIGINT',
      containersStarted: false,
      keepContainers: false,
    });

    expect(fastKill).not.toHaveBeenCalled();
    expect(performCleanup).toHaveBeenCalledWith('SIGINT');
  });

  it('skips fast-kill on SIGINT when keepContainers is true', async () => {
    const { fastKill } = await runSignalScenario({
      signal: 'SIGINT',
      containersStarted: true,
      keepContainers: true,
    });

    expect(fastKill).not.toHaveBeenCalled();
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('invokes onSignal synchronously before teardown on %s even with keepContainers', async (signal, exitCode) => {
    const order: string[] = [];
    const onSignal = jest.fn((sig, code) => { order.push(`onSignal:${sig}:${code}`); });
    const performCleanup = jest.fn(async () => { order.push('cleanup'); });

    registerSignalHandlers({
      getContainersStarted: () => true,
      keepContainers: true,
      onSignal,
      fastKillAgentContainer: jest.fn().mockResolvedValue(undefined),
      performCleanup,
      cleanupRouting: jest.fn(),
    });

    harness.handlers[signal]();
    expect(order[0]).toBe(`onSignal:${signal}:${exitCode}`);
    await flushPromises();
    expect(order).toEqual([`onSignal:${signal}:${exitCode}`, 'cleanup']);
    expect(harness.processExitSpy).toHaveBeenCalledWith(exitCode);
  });

  it('still cleans up and exits if onSignal throws', async () => {
    const performCleanup = jest.fn().mockResolvedValue(undefined);
    registerSignalHandlers({
      getContainersStarted: () => false,
      keepContainers: false,
      onSignal: () => { throw new Error('outcome write failed'); },
      fastKillAgentContainer: jest.fn().mockResolvedValue(undefined),
      performCleanup,
      cleanupRouting: jest.fn(),
    });

    harness.handlers.SIGTERM();
    await flushPromises();

    expect(performCleanup).toHaveBeenCalledWith('SIGTERM');
    expect(harness.processExitSpy).toHaveBeenCalledWith(143);
  });

  it.each([
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ] as const)('swallows errors thrown during %s handling', async (signal, exitCode) => {
    await runSignalScenario({
      signal,
      containersStarted: true,
      keepContainers: false,
      fastKillRejects: true,
    });

    // Should not throw even though fastKillAgentContainer rejects
    expect(harness.processExitSpy).toHaveBeenCalledWith(exitCode);
  });
});
