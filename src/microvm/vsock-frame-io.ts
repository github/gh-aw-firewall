import type { Socket } from 'net';
import { GuestFrameDecoder, encodeGuestFrame, type GuestProtocolFrame } from './guest-protocol';

const GUEST_VSOCK_HANDSHAKE_LIMIT = 128;

export class VsockFrameIO {
  private readonly decoder = new GuestFrameDecoder();
  private handshakeComplete = false;
  private handshakeBuffer = Buffer.alloc(0);
  private processing = Promise.resolve();
  private frameReadTimeout: NodeJS.Timeout | undefined;

  constructor(
    private readonly socket: Socket,
    private readonly readTimeoutMs: number,
    private readonly writeTimeoutMs: number,
    private readonly callbacks: {
      onFrame: (frame: GuestProtocolFrame) => Promise<void>;
      onError: (error: Error) => void;
      onClose: () => void;
      socketError: (error: NodeJS.ErrnoException) => Error;
      readTimeout: () => Error;
      writeTimeout: () => Error;
      notWritable: () => Error;
      isConnected: () => boolean;
    },
  ) {
    socket.on('data', (chunk: Buffer) => this.onData(chunk));
    socket.on('error', (error) => callbacks.onError(callbacks.socketError(error)));
    socket.on('close', () => callbacks.onClose());
  }

  get pendingBytes(): number {
    return this.decoder.pendingBytes;
  }

  send(frame: GuestProtocolFrame): Promise<void> {
    if (!this.handshakeComplete) {
      return Promise.reject(new Error('vsock CONNECT handshake is not complete'));
    }
    return this.writeRaw(encodeGuestFrame(frame));
  }

  writeRaw(data: Buffer): Promise<void> {
    const socket = this.socket;
    if (!this.callbacks.isConnected() || socket.destroyed || !socket.writable) {
      return Promise.reject(this.callbacks.notWritable());
    }
    return new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(this.callbacks.writeTimeout());
        socket.destroy();
      }, this.writeTimeoutMs);
      socket.write(data, (error) => {
        clearTimeout(timeout);
        if (error) reject(this.callbacks.socketError(error));
        else resolve();
      });
    });
  }

  clearReadTimeout(): void {
    clearTimeout(this.frameReadTimeout);
    this.frameReadTimeout = undefined;
  }

  private onData(chunk: Buffer): void {
    this.processing = this.processing.then(async () => {
      let protocolData = chunk;
      if (!this.handshakeComplete) {
        this.handshakeBuffer = Buffer.concat([this.handshakeBuffer, chunk]);
        if (this.handshakeBuffer.length > GUEST_VSOCK_HANDSHAKE_LIMIT) {
          throw new Error('vsock CONNECT response exceeded 128 bytes');
        }
        const newline = this.handshakeBuffer.indexOf(0x0a);
        if (newline === -1) return;
        const response = this.handshakeBuffer.subarray(0, newline).toString('ascii');
        if (!/^OK(?: \d+)?$/.test(response)) {
          throw new Error(`vsock CONNECT failed: ${response}`);
        }
        this.handshakeComplete = true;
        protocolData = this.handshakeBuffer.subarray(newline + 1);
        this.handshakeBuffer = Buffer.alloc(0);
      }
      for (const frame of this.decoder.push(protocolData)) {
        await this.callbacks.onFrame(frame);
      }
      this.clearReadTimeout();
      if (this.decoder.pendingBytes > 0) {
        this.frameReadTimeout = setTimeout(() => {
          this.callbacks.onError(this.callbacks.readTimeout());
        }, this.readTimeoutMs);
      }
    }).catch((error: unknown) => this.callbacks.onError(
      error instanceof Error ? error : new Error(String(error)),
    ));
  }
}
