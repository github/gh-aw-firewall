'use strict';

const { Transform } = require('stream');
const { maskCredentialPrefix } = require('./credential-protection');
const { createHandshakeReader } = require('./websocket-handshake');
const { decodeFrameHeader, frameHeaderLength } = require('./websocket-frame-header');

const MAX_PENDING_FRAMING_BYTES = 64 * 1024;

/**
 * Mask payload bytes without changing frame lengths or message fragmentation.
 * Only a possible credential suffix (plus bounded intervening framing/control
 * bytes) is retained, never an entire model message.
 */
function createPayloadQueue(req) {
  const pending = [];
  let framingBytes = 0;

  function flushPayload(stream, final = false) {
    const payload = Buffer.concat(pending.filter(part => part.payload).map(part => part.bytes));
    let safeBytes = maskCredentialPrefix(req, payload, final);
    let offset = 0;
    for (const part of pending) {
      if (!part.payload) continue;
      payload.copy(part.bytes, 0, offset, offset + part.bytes.length);
      offset += part.bytes.length;
    }
    while (pending.length) {
      const part = pending[0];
      if (!part.payload) {
        stream.push(part.bytes);
        framingBytes -= part.bytes.length;
        pending.shift();
      } else {
        const length = Math.min(safeBytes, part.bytes.length);
        if (!length) break;
        stream.push(part.bytes.subarray(0, length));
        safeBytes -= length;
        if (length === part.bytes.length) pending.shift();
        else part.bytes = part.bytes.subarray(length);
      }
    }
    if (framingBytes > MAX_PENDING_FRAMING_BYTES) throw new Error('Upstream WebSocket pending framing limit exceeded');
  }

  function addFraming(bytes) {
    pending.push({ bytes, payload: false });
    framingBytes += bytes.length;
  }

  function addPayload(bytes) {
    if (bytes.length) pending.push({ bytes, payload: true });
  }

  return { addFraming, addPayload, flushPayload };
}

function finishControl(stream, req, frame, addFraming) {
  const control = Buffer.concat(frame.control);
  if (frame.opcode === 9) {
    stream.emit('ping', control);
    return;
  }
  // Preserve the two-byte close status; only the reason is text.
  const start = frame.opcode === 8 ? Math.min(2, control.length) : 0;
  maskCredentialPrefix(req, control.subarray(start), true);
  addFraming(control);
}

function createWebSocketCredentialTransform(req) {
  const { addFraming, addPayload, flushPayload } = createPayloadQueue(req);
  let readHandshake = createHandshakeReader();
  let rejected = false;
  let header = Buffer.alloc(0);
  let frame = null;

  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        let input = chunk;
        if (rejected) return callback();
        if (readHandshake) {
          const result = readHandshake(input);
          if (!result) return callback();
          readHandshake = null;
          if (result.rejection) {
            this.push(result.rejection);
            rejected = true;
            this.emit('upgradeRejected');
            return callback();
          }
          maskCredentialPrefix(req, result.headers, true);
          this.push(result.headers);
          input = result.remaining;
        }

        while (input.length) {
          if (!frame) {
            // Frame headers are at most ten bytes in the unmasked server direction.
            const take = Math.min(frameHeaderLength(header) - header.length, input.length);
            header = Buffer.concat([header, input.subarray(0, take)]);
            input = input.subarray(take);
            const decoded = decodeFrameHeader(header);
            if (!decoded) continue;
            const { opcode, fin, length } = decoded;
            frame = { remaining: length, fin, opcode, control: [] };
            if (opcode === 8) flushPayload(this, true);
            if (opcode !== 9) addFraming(header);
            header = Buffer.alloc(0);
          }
          const take = Math.min(frame.remaining, input.length);
          const bytes = Buffer.from(input.subarray(0, take));
          input = input.subarray(take);
          frame.remaining -= take;
          if (frame.opcode >= 8) frame.control.push(bytes);
          else addPayload(bytes);
          if (frame.remaining === 0) {
            if (frame.opcode >= 8) finishControl(this, req, frame, addFraming);
            const final = frame.fin && frame.opcode < 8;
            flushPayload(this, final);
            frame = null;
          } else if (frame.opcode < 8) {
            flushPayload(this);
          }
        }
        callback();
      } catch (error) {
        callback(error);
      }
    },
    flush(callback) {
      if (readHandshake || header.length || frame) {
        callback(new Error('Truncated upstream WebSocket response'));
        return;
      }
      try {
        flushPayload(this, true);
        callback();
      } catch (error) {
        callback(error);
      }
    },
  });
}

module.exports = { createWebSocketCredentialTransform };
