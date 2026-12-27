import { GUEST_MAX_FRAME_BYTES, GuestProtocolError, type GuestProtocolFrame } from './guest-protocol-types';
import { validateGuestFrame } from './guest-protocol-validation';
import { formatError } from './identity-utils';

export function encodeGuestFrame(frame: GuestProtocolFrame): Buffer {
  validateGuestFrame(frame);
  const payload = Buffer.from(JSON.stringify(frame), 'utf8');
  if (payload.length > GUEST_MAX_FRAME_BYTES) {
    throw new GuestProtocolError(
      'invalid_frame',
      `guest frame exceeds ${GUEST_MAX_FRAME_BYTES} bytes`,
    );
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

export class GuestFrameDecoder {
  private buffered: Buffer = Buffer.alloc(0);

  get pendingBytes(): number {
    return this.buffered.length;
  }

  push(chunk: Buffer): GuestProtocolFrame[] {
    if (chunk.length === 0) return [];
    this.buffered = this.buffered.length === 0
      ? chunk
      : Buffer.concat([this.buffered, chunk]);
    const frames: GuestProtocolFrame[] = [];
    while (this.buffered.length >= 4) {
      const payloadLength = this.buffered.readUInt32BE(0);
      if (payloadLength === 0 || payloadLength > GUEST_MAX_FRAME_BYTES) {
        throw new GuestProtocolError(
          'invalid_frame',
          `Invalid guest frame length: ${payloadLength}`,
        );
      }
      if (this.buffered.length < payloadLength + 4) break;
      const payload = this.buffered.subarray(4, payloadLength + 4);
      this.buffered = this.buffered.subarray(payloadLength + 4);
      let decoded: unknown;
      try {
        decoded = JSON.parse(payload.toString('utf8'));
      } catch (error) {
        throw new GuestProtocolError(
          'invalid_frame',
          `guest frame contains invalid JSON: ${formatError(error)}`,
        );
      }
      validateGuestFrame(decoded);
      frames.push(decoded);
    }
    return frames;
  }

  finish(): void {
    if (this.buffered.length !== 0) {
      throw new GuestProtocolError(
        'invalid_frame',
        `guest connection ended with ${this.buffered.length} incomplete frame bytes`,
      );
    }
  }
}
