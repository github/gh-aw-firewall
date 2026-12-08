import { createHash } from 'crypto';

/* eslint-disable @typescript-eslint/no-require-imports */
jest.mock('../../containers/enclave/mcp-server/host-executor-client', () => ({
  createHostExecutorClient: jest.fn(),
}));
const { createHostExecutorClient } = require('../../containers/enclave/mcp-server/host-executor-client');
const { createHostExecutorRunner } = require('../../containers/enclave/mcp-server/host-executor-runner');
/* eslint-enable @typescript-eslint/no-require-imports */

describe('host executor runner admission races', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: 0 });
    jest.clearAllMocks();
  });

  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  function digest(outcome: string) {
    return createHash('sha256').update(JSON.stringify([outcome, null])).digest('hex');
  }

  function runner(client: Record<string, jest.Mock>) {
    createHostExecutorClient.mockReturnValue(client);
    return createHostExecutorRunner({
      executorBackend: 'cloud-hypervisor', entryId: 'script-entry',
    }, { nowMs: () => Date.now(), pollMs: 10, requestTimeoutMs: 20 });
  }

  function invocation(signal: AbortSignal | undefined, deadlineMs: number) {
    return {
      invocationId: 'a'.repeat(24), seedId: 'b'.repeat(32),
      admissionId: 'a'.repeat(24), executorKind: 'script' as const,
      payload: 'fixture', schema: { type: 'boolean' }, deadlineMs, signal,
    };
  }

  it('cancels after an abort that arrives while admission is in flight', async () => {
    let finishInvoke!: (response: object) => void;
    const invokeResponse = new Promise<object>(resolve => { finishInvoke = resolve; });
    const terminal = {
      ok: true, state: 'terminal', cancelGeneration: 1, outcome: 'cancelled',
      resultDigest: digest('cancelled'),
    };
    const client = {
      invoke: jest.fn(() => invokeResponse),
      status: jest.fn(async () => terminal),
      cancel: jest.fn(async () => ({ ok: true, cancelGeneration: 1 })),
      settle: jest.fn(async () => ({ ...terminal, state: 'settled' })),
    };
    const controller = new AbortController();
    const hostRunner = runner(client);
    const pending = hostRunner.runInvocation(invocation(controller.signal, 1000));

    controller.abort();
    expect(client.cancel).not.toHaveBeenCalled();
    finishInvoke({ ok: true, state: 'running', cancelGeneration: 0 });
    await jest.advanceTimersByTimeAsync(10);

    await expect(pending).resolves.toEqual({ status: 'cancelled', timedOut: false, exitCode: 1 });
    expect(client.cancel).toHaveBeenCalledTimes(1);
    expect(client.settle).toHaveBeenCalledTimes(1);
  });

  it('settles a host timeout observed after invoke without issuing broker cancellation', async () => {
    const terminal = {
      ok: true, state: 'terminal', cancelGeneration: 0, outcome: 'timeout',
      resultDigest: digest('timeout'),
    };
    const client = {
      invoke: jest.fn(async () => ({ ok: true, state: 'running', cancelGeneration: 0 })),
      status: jest.fn(async () => terminal),
      cancel: jest.fn(),
      settle: jest.fn(async () => ({ ...terminal, state: 'settled' })),
    };
    const hostRunner = runner(client);
    const pending = hostRunner.runInvocation(invocation(undefined, 5));

    await jest.advanceTimersByTimeAsync(10);

    await expect(pending).resolves.toEqual({ status: 'completed', timedOut: true, exitCode: 1 });
    expect(client.invoke).toHaveBeenCalledTimes(1);
    expect(client.cancel).not.toHaveBeenCalled();
    expect(client.settle).toHaveBeenCalledTimes(1);
  });
});
