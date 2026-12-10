import { Writable } from 'stream';
import { GuestTransportError, type GuestExecutionDiagnostics } from './execution-diagnostics';
import { GuestProtocolError, type GuestExecuteFrame, type GuestProtocolFrame } from './guest-protocol';
import { GuestExecutionError, VsockPendingExecution } from './vsock-pending-execution';

const frame: GuestExecuteFrame = {
  version: 1, type: 'execute', requestId: 'request', argv: ['true'],
  env: {}, cwd: '/', uid: 1, gid: 1, tty: false,
};

function setup() {
  const sent: GuestProtocolFrame[] = [];
  const events: GuestExecutionDiagnostics[] = [];
  let output = '';
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      output += chunk.toString();
      callback();
    },
  });
  const destroy = jest.fn();
  const fail = jest.fn();
  const pending = new VsockPendingExecution({
    pendingFrameBytes: () => 3,
    send: async (value) => { sent.push(value); },
    fail,
    destroy,
    cancellationGraceMs: 5,
  });
  const request = {
    argv: frame.argv, env: frame.env, cwd: frame.cwd, uid: frame.uid, gid: frame.gid,
    stdout, filterWorkflowCommands: true,
    onDiagnostics: (value: GuestExecutionDiagnostics) => events.push(value),
  };
  return { pending, request, sent, events, destroy, fail, output: () => output };
}

describe('VsockPendingExecution', () => {
  it('handles fake output and result frames with request validation and diagnostics', async () => {
    const state = setup();
    const result = state.pending.start(state.request, 'request', frame);
    await expect(state.pending.output({
      version: 1, type: 'stdout', requestId: 'other', data: '',
    })).rejects.toBeInstanceOf(GuestProtocolError);
    const output = {
      version: 1 as const, type: 'stdout' as const, requestId: 'request',
      data: Buffer.from('hello\n').toString('base64'),
    };
    state.pending.noteFrame(output);
    await state.pending.output(output);
    const response = {
      version: 1 as const, type: 'result' as const, requestId: 'request',
      exitCode: 0, signal: null, timedOut: false,
    };
    state.pending.noteFrame(response);
    await state.pending.result(response);
    await expect(result).resolves.toEqual({ requestId: 'request', exitCode: 0, signal: null, timedOut: false });
    expect(state.output()).toBe('hello\n');
    expect(state.pending.requestId).toBeUndefined();
    expect(state.events[state.events.length - 1]).toMatchObject({
      phase: 'result', framesReceived: 2, stdoutBytes: 6, resultReceived: true, pendingFrameBytes: 3,
    });
  });

  it('flushes buffered output and records guest rejection without a socket', async () => {
    const state = setup();
    const result = state.pending.start(state.request, 'request', frame);
    await state.pending.output({
      version: 1, type: 'stdout', requestId: 'request',
      data: Buffer.from('::').toString('base64'),
    });
    const error = new GuestExecutionError({
      version: 1, type: 'error', requestId: 'request',
      code: 'invalid_request', message: 'resolve cwd: private detail',
    });
    state.pending.reject(error);
    await expect(result).rejects.toBe(error);
    expect(state.output()).toBe('::');
    expect(state.events[state.events.length - 1]).toMatchObject({
      phase: 'failed', failureReason: 'guest-rejected',
      protocolCode: 'invalid_request', rejectionStage: 'cwd-resolution',
    });
    expect(JSON.stringify(state.events)).not.toContain('private detail');
  });

  it('cancels on timeout, flushes output, and completes after the grace period', async () => {
    const state = setup();
    const result = state.pending.start({ ...state.request, timeoutMs: 10 }, 'request', frame);
    await state.pending.output({
      version: 1, type: 'stdout', requestId: 'request',
      data: Buffer.from('::').toString('base64'),
    });
    await expect(result).resolves.toEqual({
      requestId: 'request',
      exitCode: 124,
      signal: null,
      timedOut: true,
      hostTimedOut: true,
    });
    expect(state.sent).toContainEqual({
      version: 1, type: 'cancel', requestId: 'request', reason: 'host timeout after 10ms',
    });
    expect(state.output()).toBe('::');
    expect(state.destroy).toHaveBeenCalledTimes(1);
    expect(state.fail).not.toHaveBeenCalled();
    expect(state.events[state.events.length - 1]).toMatchObject({ phase: 'result', resultReceived: false, timedOut: true });
  });

  it('omits hostTimedOut when only the guest reports timedOut before the host timer fires', async () => {
    const state = setup();
    const result = state.pending.start({ ...state.request, timeoutMs: 60_000 }, 'request', frame);
    await state.pending.result({
      version: 1, type: 'result', requestId: 'request',
      exitCode: 124, signal: null, timedOut: true,
    });
    await expect(result).resolves.toEqual({
      requestId: 'request',
      exitCode: 124,
      signal: null,
      timedOut: true,
    });
  });

  it('does not time out while flushing output after receiving a guest result', async () => {
    jest.useFakeTimers();
    try {
      const state = setup();
      let drain: (() => void) | undefined;
      const stdout = new Writable({
        highWaterMark: 1,
        write: (_chunk, _encoding, callback) => { drain = callback; },
      });
      const result = state.pending.start({ ...state.request, stdout, timeoutMs: 10 }, 'request', frame);
      await state.pending.output({
        version: 1, type: 'stdout', requestId: 'request', data: Buffer.from('::').toString('base64'),
      });
      const flushing = state.pending.result({
        version: 1, type: 'result', requestId: 'request', exitCode: 0, signal: null, timedOut: false,
      });
      await jest.advanceTimersByTimeAsync(11);
      expect(drain).toBeDefined();
      drain?.();
      await flushing;
      await expect(result).resolves.toMatchObject({ exitCode: 0, timedOut: false });
      expect(state.sent.some((message) => message.type === 'cancel')).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('preserves the original error when flushing rejected output fails', async () => {
    const state = setup();
    const stdout = new Writable({ write: (_chunk, _encoding, callback) => callback(new Error('output')) });
    stdout.on('error', () => undefined);
    const result = state.pending.start({ ...state.request, stdout }, 'request', frame);
    await state.pending.output({
      version: 1, type: 'stdout', requestId: 'request',
      data: Buffer.from('::').toString('base64'),
    });
    const error = new GuestTransportError('guest-disconnected');
    state.pending.reject(error);
    await expect(result).rejects.toBe(error);
  });
});
