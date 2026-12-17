'use strict';

function frameHeaderLength(bytes) {
  if (bytes.length < 2) return 2;
  const size = bytes[1] & 0x7f;
  return size === 126 ? 4 : size === 127 ? 10 : 2;
}

// Return null until the complete unmasked server header is available.
function decodeFrameHeader(bytes) {
  const headerLength = frameHeaderLength(bytes);
  if (bytes.length < headerLength) return null;
  const opcode = bytes[0] & 0x0f;
  const fin = (bytes[0] & 0x80) !== 0;
  if ((bytes[0] & 0x70) || (bytes[1] & 0x80) || ![0, 1, 2, 8, 9, 10].includes(opcode)) {
    throw new Error('Unsupported upstream WebSocket frame');
  }
  const length = headerLength === 10 ? Number(bytes.readBigUInt64BE(2))
    : headerLength === 4 ? bytes.readUInt16BE(2) : bytes[1];
  if (!Number.isSafeInteger(length) || (opcode >= 8 && (!fin || length > 125))) {
    throw new Error('Invalid upstream WebSocket frame length');
  }
  return { opcode, fin, length, headerLength };
}

module.exports = { decodeFrameHeader, frameHeaderLength };
