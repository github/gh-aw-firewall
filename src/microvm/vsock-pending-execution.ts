import { constants as osConstants } from 'os';
import { writeWithBackpressure } from '../stream-utils';
import {
  GUEST_PROTOCOL_VERSION, GuestProtocolError,
  type GuestErrorFrame, type GuestProtocolFrame, type GuestResultFrame, type GuestStreamFrame,
} from './guest-protocol';
import {
  GuestTransportError, classifyGuestRejection, type GuestExecutionDiagnostics, type GuestExecutionFailureReason,
} from './execution-diagnostics';
import type { GuestExecutionRequest, GuestExecutionResult } from './vsock-client';
import { WorkflowCommandFilter } from './workflow-command-filter';

export class GuestExecutionError extends Error {
  constructor(readonly frame: GuestErrorFrame) {
    super(`guest ${frame.code}: ${frame.message}`);
    this.name = 'GuestExecutionError';
  }
}

export function guestExecutionFailureReason(error: unknown): GuestExecutionFailureReason | undefined {
  if (error instanceof GuestTransportError) return error.reason;
  if (error instanceof GuestExecutionError) return 'guest-rejected';
  if (error instanceof GuestProtocolError) return 'guest-protocol-error';
  return undefined;
}

interface PendingExecution {
  readonly requestId: string;
  readonly outputs: Pick<GuestExecutionRequest, 'stdout' | 'stderr' | 'rawStdout' | 'rawStderr' | 'onDiagnostics'>;
  readonly stdoutFilter?: WorkflowCommandFilter;
  readonly stderrFilter?: WorkflowCommandFilter;
  readonly resolve: (result: GuestExecutionResult) => void;
  readonly reject: (error: Error) => void;
  hostTimedOut: boolean;
  timeout?: NodeJS.Timeout;
  cancellation?: NodeJS.Timeout;
  readonly startedAt: number;
  readonly diagnostics: GuestExecutionDiagnostics;
}

export class VsockPendingExecution {
  private pending: PendingExecution | undefined;

  constructor(private readonly callbacks: {
    pendingFrameBytes: () => number;
    send: (frame: GuestProtocolFrame) => Promise<void>;
    fail: (error: Error) => void;
    destroy: () => void;
    cancellationGraceMs: number;
  }) {}

  get requestId(): string | undefined {
    return this.pending?.requestId;
  }

  get active(): boolean {
    return this.pending !== undefined;
  }

  start(request: GuestExecutionRequest, requestId: string, frame: GuestProtocolFrame): Promise<GuestExecutionResult> {
    return new Promise<GuestExecutionResult>((resolve, reject) => {
      const pending: PendingExecution = {
        requestId,
        outputs: {
          stdout: request.stdout, stderr: request.stderr,
          rawStdout: request.rawStdout, rawStderr: request.rawStderr, onDiagnostics: request.onDiagnostics,
        },
        stdoutFilter: request.filterWorkflowCommands && request.stdout ? new WorkflowCommandFilter() : undefined,
        stderrFilter: request.filterWorkflowCommands && request.stderr ? new WorkflowCommandFilter() : undefined,
        resolve, reject, hostTimedOut: false, startedAt: performance.now(),
        diagnostics: {
          phase: 'sending', elapsedMs: 0, framesReceived: 0, stdoutBytes: 0,
          stderrBytes: 0, pendingFrameBytes: 0, resultReceived: false,
        },
      };
      this.pending = pending;
      this.publish(pending, 'sending');
      if (request.timeoutMs !== undefined) {
        pending.timeout = setTimeout(() => {
          pending.hostTimedOut = true;
          pending.diagnostics.timedOut = true;
          this.publish(pending, 'host-timeout');
          void this.callbacks.send({
            version: GUEST_PROTOCOL_VERSION, type: 'cancel', requestId,
            reason: `host timeout after ${request.timeoutMs}ms`,
          }).catch((error) => this.callbacks.fail(toError(error)));
          pending.cancellation = setTimeout(() => {
            if (this.pending !== pending) return;
            void this.completeTimedOut(pending);
          }, this.callbacks.cancellationGraceMs);
        }, request.timeoutMs);
      }
      void this.callbacks.send(frame).then(() => {
        if (this.pending !== pending) return;
        pending.diagnostics.sendCompletedMs = Math.max(0, Math.round(performance.now() - pending.startedAt));
        this.publish(pending, 'sent');
      }).catch((error) => this.callbacks.fail(toError(error)));
    });
  }

  noteFrame(frame: GuestProtocolFrame): void {
    const pending = this.pending;
    if (!pending) return;
    pending.diagnostics.framesReceived += 1;
    pending.diagnostics.lastFrameType = frame.type;
    if (pending.diagnostics.firstResponseMs === undefined) {
      pending.diagnostics.firstResponseMs = Math.max(0, Math.round(performance.now() - pending.startedAt));
      this.publish(pending, 'first-response');
    }
  }

  noteCancel(requestId: string): void {
    if (this.pending?.requestId === requestId) this.publish(this.pending, 'cancel');
  }

  async output(frame: GuestStreamFrame): Promise<void> {
    const pending = this.require(frame.requestId);
    const data = Buffer.from(frame.data, 'base64');
    pending.diagnostics[frame.type === 'stdout' ? 'stdoutBytes' : 'stderrBytes'] += data.length;
    const destination = frame.type === 'stdout' ? pending.outputs.stdout : pending.outputs.stderr;
    const rawDestination = frame.type === 'stdout' ? pending.outputs.rawStdout : pending.outputs.rawStderr;
    const filter = frame.type === 'stdout' ? pending.stdoutFilter : pending.stderrFilter;
    try {
      if (rawDestination) await writeWithBackpressure(rawDestination, data);
      if (destination) {
        const presented = filter?.push(data) ?? data;
        if (presented.length > 0) await writeWithBackpressure(destination, presented);
      }
    } catch {
      throw new GuestTransportError('guest-output-failed', 'guest output failed');
    }
  }

  async result(frame: GuestResultFrame): Promise<void> {
    const pending = this.require(frame.requestId);
    clearTimeout(pending.timeout);
    clearTimeout(pending.cancellation);
    pending.diagnostics.resultReceived = true;
    pending.diagnostics.exitCode = frame.exitCode;
    pending.diagnostics.signal = frame.signal === null || Object.prototype.hasOwnProperty.call(osConstants.signals, frame.signal)
      || /^SIG(?:[1-9]|[1-5][0-9]|6[0-4])$/.test(frame.signal) ? frame.signal : null;
    pending.diagnostics.timedOut = frame.timedOut;
    await this.flushOutput(pending);
    this.complete(frame);
  }

  reject(error: Error): void {
    if (!this.pending) return;
    const pending = this.pending;
    pending.diagnostics.failureReason = guestExecutionFailureReason(error);
    if (error instanceof GuestTransportError) pending.diagnostics.socketCode = error.socketCode;
    if (error instanceof GuestExecutionError) {
      pending.diagnostics.protocolCode = error.frame.code;
      pending.diagnostics.rejectionStage = classifyGuestRejection(error.frame.message);
    }
    if (error instanceof GuestProtocolError) pending.diagnostics.protocolCode = error.code;
    this.publish(pending, 'failed');
    clearTimeout(pending.timeout);
    clearTimeout(pending.cancellation);
    this.pending = undefined;
    void this.finishRejected(pending, error);
  }

  private require(requestId: string): PendingExecution {
    if (!this.pending || this.pending.requestId !== requestId) {
      throw new GuestProtocolError('request_not_found', `Unexpected guest request id: ${requestId}`);
    }
    return this.pending;
  }

  private complete(frame: GuestResultFrame): void {
    const pending = this.require(frame.requestId);
    if (pending.hostTimedOut) pending.diagnostics.timedOut = true;
    this.publish(pending, 'result');
    clearTimeout(pending.timeout);
    clearTimeout(pending.cancellation);
    this.pending = undefined;
    if (pending.hostTimedOut || frame.timedOut) {
      pending.resolve({
        requestId: frame.requestId,
        exitCode: 124,
        signal: frame.signal,
        timedOut: true,
        ...(pending.hostTimedOut ? { hostTimedOut: true } : {}),
      });
      return;
    }
    pending.resolve({
      requestId: frame.requestId,
      exitCode: frame.exitCode ?? 128 + signalNumber(frame.signal),
      signal: frame.signal,
      timedOut: false,
    });
  }

  private async flushOutput(pending: PendingExecution): Promise<void> {
    const streams = [
      [pending.outputs.stdout, pending.stdoutFilter],
      [pending.outputs.stderr, pending.stderrFilter],
    ] as const;
    for (const [destination, filter] of streams) {
      if (!destination || !filter) continue;
      const trailing = filter.finish();
      try {
        if (trailing.length > 0) await writeWithBackpressure(destination, trailing);
      } catch {
        throw new GuestTransportError('guest-output-failed', 'guest output failed');
      }
    }
  }

  private async completeTimedOut(pending: PendingExecution): Promise<void> {
    try {
      await this.flushOutput(pending);
      if (this.pending !== pending) return;
      this.complete({
        version: GUEST_PROTOCOL_VERSION, type: 'result', requestId: pending.requestId,
        exitCode: 124, signal: null, timedOut: true,
      });
      this.callbacks.destroy();
    } catch (error) {
      this.callbacks.fail(toError(error));
    }
  }

  private async finishRejected(pending: PendingExecution, error: Error): Promise<void> {
    try {
      await this.flushOutput(pending);
    } catch {
      // Preserve the transport/protocol error that terminated the request.
    }
    pending.reject(error);
  }

  private publish(pending: PendingExecution, phase: GuestExecutionDiagnostics['phase']): void {
    pending.diagnostics.phase = phase;
    pending.diagnostics.elapsedMs = Math.max(0, Math.round(performance.now() - pending.startedAt));
    pending.diagnostics.pendingFrameBytes = this.callbacks.pendingFrameBytes();
    pending.outputs.onDiagnostics?.({ ...pending.diagnostics });
  }
}

function signalNumber(signal: string | null): number {
  if (!signal) return 0;
  const numericFallback = /^SIG(\d+)$/.exec(signal);
  if (numericFallback) return Number(numericFallback[1]);
  return osConstants.signals[signal as keyof typeof osConstants.signals] ?? 0;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
