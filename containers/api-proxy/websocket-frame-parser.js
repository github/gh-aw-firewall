'use strict';

const MAX_WS_BUFFER = 1024 * 1024;

/**
 * Parse WebSocket frames from a buffer (server→client direction, unmasked).
 *
 * Returns an object with:
 *   - messages: Array of decoded text frame payloads (strings)
 *   - consumed: Number of bytes consumed from the buffer
 *
 * Handles both unfragmented text frames (FIN=1, opcode=1) and fragmented
 * messages (FIN=0 initial frame + continuation frames with opcode=0,
 * terminated by a FIN=1 continuation frame). The `fragments` array is
 * carried across calls to support fragmentation that spans data events.
 *
 * Other frame types (binary, ping, pong, close) are consumed but their
 * payloads are not returned.
 *
 * @param {Buffer} buf - Buffer containing WebSocket frame data
 * @param {Buffer[]} [fragments] - Mutable array for accumulating fragment payloads across calls
 * @returns {{ messages: string[], consumed: number }}
 */
function parseWebSocketFrames(buf, fragments) {
  const messages = [];
  let pos = 0;

  while (pos + 2 <= buf.length) {
    const firstByte = buf[pos];
    const secondByte = buf[pos + 1];
    const fin = (firstByte & 0x80) !== 0;
    const opcode = firstByte & 0x0F;
    const masked = (secondByte & 0x80) !== 0;
    let payloadLength = secondByte & 0x7F;
    let headerSize = 2;

    if (payloadLength === 126) {
      if (pos + 4 > buf.length) break;
      payloadLength = buf.readUInt16BE(pos + 2);
      headerSize = 4;
    } else if (payloadLength === 127) {
      if (pos + 10 > buf.length) break;
      payloadLength = Number(buf.readBigUInt64BE(pos + 2));
      headerSize = 10;
    }

    if (masked) {
      if (pos + headerSize + 4 > buf.length) break;
      headerSize += 4; // masking key length
    }

    const frameEnd = pos + headerSize + payloadLength;
    if (frameEnd > buf.length) break;

    // Extract payload from the frame
    const payloadStart = pos + headerSize;
    let payload;
    if (masked) {
      const maskKeyStart = payloadStart - 4;
      const maskingKey = buf.slice(maskKeyStart, maskKeyStart + 4);
      const maskedPayload = buf.slice(payloadStart, frameEnd);
      payload = Buffer.allocUnsafe(payloadLength);
      for (let i = 0; i < payloadLength; i++) {
        payload[i] = maskedPayload[i] ^ maskingKey[i % 4];
      }
    } else {
      payload = buf.slice(payloadStart, frameEnd);
    }

    if (opcode === 1 && fin) {
      // Unfragmented text frame — complete message in a single frame
      messages.push(payload.toString('utf8'));
    } else if (opcode === 1 && !fin) {
      // Start of a fragmented text message (FIN=0, opcode=text)
      if (fragments) {
        fragments.length = 0; // reset any prior incomplete fragment
        fragments.push(payload);
      }
    } else if (opcode === 0) {
      // Continuation frame
      if (fragments && fragments.length > 0) {
        fragments.push(payload);
        if (fin) {
          // Final continuation frame — reassemble the full message
          messages.push(Buffer.concat(fragments).toString('utf8'));
          fragments.length = 0;
        }
      }
    }
    // Other opcodes (binary=2, close=8, ping=9, pong=10) are silently consumed

    pos = frameEnd;
  }

  return { messages, consumed: pos };
}

/** Buffer an upstream HTTP upgrade response and subsequent WebSocket frames. */
class WebSocketFrameParser {
  #buffer = Buffer.alloc(0);
  #fragments = [];
  #headerParsed = false;
  totalBytes = 0;
  headerBytes = 0;
  messageCount = 0;

  push(chunk, onResponse) {
    this.totalBytes += chunk.length;
    this.#buffer = Buffer.concat([this.#buffer, chunk]);
    if (this.#buffer.length > MAX_WS_BUFFER) {
      this.#buffer = Buffer.alloc(0);
      this.#fragments.length = 0;
      this.#headerParsed = true;
      return [];
    }

    if (!this.#headerParsed) {
      const headerEnd = this.#buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return [];
      const statusLine = this.#buffer.subarray(0, this.#buffer.indexOf('\r\n')).toString('latin1');
      const status = /^HTTP\/1\.[01] ([1-5][0-9]{2})(?: |$)/.exec(statusLine);
      onResponse(status ? Number(status[1]) : null);
      this.headerBytes = headerEnd + 4;
      this.#buffer = this.#buffer.slice(this.headerBytes);
      this.#headerParsed = true;
    }

    const { messages, consumed } = parseWebSocketFrames(this.#buffer, this.#fragments);
    if (consumed > 0) this.#buffer = this.#buffer.slice(consumed);
    this.messageCount += messages.length;
    return messages;
  }
}

module.exports = { parseWebSocketFrames, WebSocketFrameParser };
