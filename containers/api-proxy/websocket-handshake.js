'use strict';

const { STATUS_CODES } = require('http');

const MAX_HANDSHAKE_BYTES = 16 * 1024;

function createHandshakeReader() {
  let pending = Buffer.alloc(0);

  return function readHandshake(chunk) {
    const bytes = Buffer.concat([pending, chunk]);
    const end = bytes.indexOf('\r\n\r\n');
    if ((end === -1 ? bytes.length : end + 4) > MAX_HANDSHAKE_BYTES) {
      throw new Error('Upstream WebSocket handshake limit exceeded');
    }
    if (end === -1) {
      pending = bytes;
      return null;
    }

    const headers = bytes.subarray(0, end + 4);
    const text = headers.toString('latin1');
    const status = /^HTTP\/1\.[01] ([1-5][0-9]{2})(?: |\r)/.exec(text);
    if (!status) throw new Error('Invalid upstream WebSocket handshake');
    if (status[1] !== '101') {
      // Preserve the status but never tunnel compressed or chunked diagnostics.
      const code = Number(status[1]);
      return {
        rejection: `HTTP/1.1 ${code} ${STATUS_CODES[code] || 'Upstream Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      };
    }
    if (/\r\nsec-websocket-extensions\s*:/i.test(text)) {
      throw new Error('Unrequested upstream WebSocket extension');
    }
    return { headers, remaining: bytes.subarray(end + 4) };
  };
}

module.exports = { createHandshakeReader };
