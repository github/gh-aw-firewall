import { randomBytes } from 'crypto';
import * as net from 'net';
import type { Writable } from 'stream';
import {
  GUEST_PROTOCOL_VERSION,
  GUEST_MAX_STREAM_CHUNK_BYTES,
  GuestProtocolError,
  type GuestExecuteFrame,
  type GuestProtocolFrame,
  type GuestReadyFrame,
} from './guest-protocol';
import { GuestTransportError, type GuestExecutionDiagnostics } from './execution-diagnostics';
import { VsockFrameIO } from './vsock-frame-io';
import { GuestExecutionError, VsockPendingExecution } from './vsock-pending-execution';
export { GuestExecutionError, guestExecutionFailureReason } from './vsock-pending-execution';

export interface MicrovmVsockClientOptions {
  readonly socketPath: string;
  readonly guestPort: number;
  readonly connectTimeoutMs?: number;
  readonly readTimeoutMs?: number;
  readonly writeTimeoutMs?: number;
  readonly cancellationGraceMs?: number;
}

export interface GuestExecutionRequest {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly uid: number;
  readonly gid: number;
  readonly tty?: boolean;
  readonly timeoutMs?: number;
  readonly requestId?: string;
  readonly auditOutput?: boolean;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  readonly rawStdout?: Writable;
  readonly rawStderr?: Writable;
  readonly filterWorkflowCommands?: boolean;
  readonly onDiagnostics?: (value: GuestExecutionDiagnostics) => void;
}

export interface GuestExecutionResult {
  readonly requestId: string;
  readonly exitCode: number;
  readonly signal: string | null;
  readonly timedOut: boolean;
  readonly hostTimedOut?: boolean;
}

function socketFailure(error: NodeJS.ErrnoException): GuestTransportError {
  const code = error.code;
  return new GuestTransportError('guest-socket-error', 'guest socket failed',
    code === 'ECONNRESET' || code === 'ECONNREFUSED' || code === 'EPIPE'
      || code === 'ETIMEDOUT' || code === 'ENOENT' || code === 'EACCES' ? code : undefined);
}

/**
 * Host endpoint for a VMM's CONNECT-over-UDS vsock mapping (the convention
 * used by VMMs that expose vsock via a host UDS socket). Speaks the AWF
 * framed guest protocol once the handshake
 * completes; independent of which VMM backend owns the socket.
 */
export class MicrovmVsockClient {
  private readonly connectTimeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly writeTimeoutMs: number;
  private readonly cancellationGraceMs: number;
  private frameIO: VsockFrameIO | undefined;
  private socket: net.Socket | undefined;
  private ready: GuestReadyFrame | undefined;
  private readonly pending: VsockPendingExecution;
  private readyWaiter: {
    resolve: (frame: GuestReadyFrame) => void;
    reject: (error: Error) => void;
  } | undefined;
  private shutdownWaiter: {
    resolve: () => void;
    reject: (error: Error) => void;
  } | undefined;
  constructor(private readonly options: MicrovmVsockClientOptions) {
    if (!Number.isInteger(options.guestPort) || options.guestPort < 1 || options.guestPort > 65_535) {
      throw new Error(`guest vsock port must be in 1-65535: ${options.guestPort}`);
    }
    this.connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
    this.readTimeoutMs = options.readTimeoutMs ?? 30_000;
    this.writeTimeoutMs = options.writeTimeoutMs ?? 5_000;
    this.cancellationGraceMs = options.cancellationGraceMs ?? 2_000;
    this.pending = new VsockPendingExecution({
      pendingFrameBytes: () => this.frameIO?.pendingBytes ?? 0,
      send: (frame) => this.send(frame),
      fail: (error) => this.fail(error),
      destroy: () => this.socket?.destroy(),
      cancellationGraceMs: this.cancellationGraceMs,
    });
  }

  async connect(): Promise<GuestReadyFrame> {
    if (this.socket) throw new Error('guest vsock client is already connected');
    const socket = net.createConnection({ path: this.options.socketPath });
    this.socket = socket;
    this.frameIO = new VsockFrameIO(socket, this.readTimeoutMs, this.writeTimeoutMs, {
      onFrame: (frame) => this.handleFrame(frame),
      onError: (error) => this.fail(error),
      onClose: () => this.onClose(),
      socketError: socketFailure,
      readTimeout: () => new GuestTransportError('guest-read-timeout',
        `guest frame read timed out after ${this.readTimeoutMs}ms`),
      writeTimeout: () => new GuestTransportError('guest-write-timeout',
        `guest write timed out after ${this.writeTimeoutMs}ms`),
      notWritable: () => new GuestTransportError('guest-not-writable', 'guest connection is not writable'),
      isConnected: () => this.socket === socket,
    });
    await withTimeout(
      new Promise<void>((resolve, reject) => {
        socket.once('connect', resolve);
        socket.once('error', reject);
      }),
      this.connectTimeoutMs,
      `guest vsock UDS connect timed out after ${this.connectTimeoutMs}ms`,
    );
    await this.frameIO.writeRaw(Buffer.from(`CONNECT ${this.options.guestPort}\n`, 'ascii'));

    return withTimeout(
      new Promise<GuestReadyFrame>((resolve, reject) => {
        this.readyWaiter = { resolve, reject };
        if (this.ready) {
          this.readyWaiter = undefined;
          resolve(this.ready);
        }
      }),
      this.connectTimeoutMs,
      `guest readiness timed out after ${this.connectTimeoutMs}ms`,
    );
  }

  execute(request: GuestExecutionRequest): Promise<GuestExecutionResult> {
    if (!this.ready || !this.socket) {
      return Promise.reject(new Error('guest supervisor is not ready'));
    }
    if (this.pending.active) {
      return Promise.reject(new Error(
        `guest request ${this.pending.requestId} is still running`,
      ));
    }
    if (request.tty && !this.ready.capabilities.tty) {
      return Promise.reject(new Error('guest supervisor does not support TTY execution'));
    }
    const requestId = request.requestId ??
      `exec-${process.pid}-${randomBytes(8).toString('hex')}`;
    const frame: GuestExecuteFrame = {
      version: GUEST_PROTOCOL_VERSION,
      type: 'execute',
      requestId,
      argv: request.argv,
      env: request.env,
      cwd: request.cwd,
      uid: request.uid,
      gid: request.gid,
      tty: request.tty ?? false,
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    };

    return this.pending.start(request, requestId, frame);
  }

  async writeStdin(data: Buffer, requestId = this.pending.requestId): Promise<void> {
    if (!requestId) throw new Error('No active guest request');
    for (let offset = 0; offset < data.length; offset += GUEST_MAX_STREAM_CHUNK_BYTES) {
      await this.send({
        version: GUEST_PROTOCOL_VERSION,
        type: 'stdin',
        requestId,
        data: data.subarray(offset, offset + GUEST_MAX_STREAM_CHUNK_BYTES)
          .toString('base64'),
      });
    }
  }

  endStdin(requestId = this.pending.requestId): Promise<void> {
    if (!requestId) return Promise.reject(new Error('No active guest request'));
    return this.send({
      version: GUEST_PROTOCOL_VERSION,
      type: 'stdin',
      requestId,
      eof: true,
    });
  }

  cancel(reason = 'host cancellation', requestId = this.pending.requestId): Promise<void> {
    if (!requestId) return Promise.reject(new Error('No active guest request'));
    this.pending.noteCancel(requestId);
    return this.send({
      version: GUEST_PROTOCOL_VERSION,
      type: 'cancel',
      requestId,
      reason,
    });
  }

  resize(columns: number, rows: number, requestId = this.pending.requestId): Promise<void> {
    if (!requestId) return Promise.reject(new Error('No active guest request'));
    if (!this.ready?.capabilities.resize) {
      return Promise.reject(new Error('guest supervisor does not support TTY resize'));
    }
    return this.send({
      version: GUEST_PROTOCOL_VERSION,
      type: 'resize',
      requestId,
      columns,
      rows,
    });
  }

  async shutdown(): Promise<void> {
    if (!this.socket) return;
    if (this.pending.active) throw new Error('Cannot shut down guest while a request is running');
    const requestId = 'shutdown';
    const acknowledgment = withTimeout(
      new Promise<void>((resolve, reject) => {
        this.shutdownWaiter = { resolve, reject };
      }),
      this.connectTimeoutMs,
      `guest shutdown acknowledgment timed out after ${this.connectTimeoutMs}ms`,
    );
    await this.send({
      version: GUEST_PROTOCOL_VERSION,
      type: 'shutdown',
      requestId,
    });
    await acknowledgment;
    this.socket.end();
    this.socket = undefined;
  }

  destroy(error?: Error): void {
    this.socket?.destroy(error);
    this.socket = undefined;
  }

  private async handleFrame(frame: GuestProtocolFrame): Promise<void> {
    this.pending.noteFrame(frame);
    if (frame.type === 'ready') {
      if (this.ready) throw new GuestProtocolError('invalid_frame', 'Duplicate ready frame');
      this.ready = frame;
      this.readyWaiter?.resolve(frame);
      this.readyWaiter = undefined;
      return;
    }
    if (frame.type === 'error') {
      const error = new GuestExecutionError(frame);
      if (this.pending.requestId === frame.requestId) {
        this.pending.reject(error);
      } else {
        this.fail(error);
      }
      return;
    }
    if (frame.type === 'stdout' || frame.type === 'stderr') {
      await this.pending.output(frame);
      return;
    }
    if (frame.type === 'result') {
      await this.pending.result(frame);
      return;
    }
    if (frame.type === 'shutting_down') {
      this.shutdownWaiter?.resolve();
      this.shutdownWaiter = undefined;
      return;
    }
    throw new GuestProtocolError(
      'invalid_frame',
      `Unexpected ${frame.type} frame from guest`,
    );
  }

  private send(frame: GuestProtocolFrame): Promise<void> {
    if (!this.frameIO) {
      return Promise.reject(new Error('vsock CONNECT handshake is not complete'));
    }
    return this.frameIO.send(frame);
  }

  private fail(error: Error): void {
    this.frameIO?.clearReadTimeout();
    this.readyWaiter?.reject(error);
    this.readyWaiter = undefined;
    this.shutdownWaiter?.reject(error);
    this.shutdownWaiter = undefined;
    this.pending.reject(error);
    if (this.socket && !this.socket.destroyed) this.socket.destroy();
  }

  private onClose(): void {
    if (this.pending.active) {
      this.pending.reject(new GuestTransportError('guest-disconnected',
        `guest disconnected while request ${this.pending.requestId} was running`,
      ));
    }
    if (!this.ready) {
      this.readyWaiter?.reject(new Error('guest disconnected before readiness'));
      this.readyWaiter = undefined;
    }
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(message)), timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}
