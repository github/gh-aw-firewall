'use strict';

const { decodeFrameHeader } = require('./websocket-frame-header');

it.each([
  [[0x01, 125], 1, false, 125],
  [[0x80, 126, 1, 0], 0, true, 256],
  [[0x82, 127, 0, 0, 0, 0, 0, 1, 0, 0], 2, true, 65536],
])('waits for a complete header before decoding %j', (bytes, opcode, fin, length) => {
  const header = Buffer.from(bytes);
  for (let i = 0; i < header.length; i++) {
    expect(decodeFrameHeader(header.subarray(0, i))).toBeNull();
  }
  expect(decodeFrameHeader(header)).toEqual({ opcode, fin, length, headerLength: header.length });
});

it.each([
  ['reserved opcode', [0x83, 0], 'Unsupported upstream WebSocket frame'],
  ['fragmented ping', [0x09, 0], 'Invalid upstream WebSocket frame length'],
  ['oversized pong', [0x8a, 126, 0, 126], 'Invalid upstream WebSocket frame length'],
  ['unsafe length', [0x82, 127, 0, 32, 0, 0, 0, 0, 0, 0], 'Invalid upstream WebSocket frame length'],
])('rejects %s', (_label, bytes, message) => {
  expect(() => decodeFrameHeader(Buffer.from(bytes))).toThrow(message);
});
