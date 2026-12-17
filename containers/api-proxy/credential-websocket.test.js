'use strict';

const { Readable } = require('stream');
const { buffer } = require('stream/consumers');
const { rememberInjectedCredentials } = require('./credential-protection');
const { createWebSocketCredentialTransform } = require('./credential-websocket');

const handshake = Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n');

function transform(chunks) {
  const req = {};
  rememberInjectedCredentials(req, { 'x-api-key': 'SECRET-DUMMY' });
  return Readable.from(chunks).pipe(createWebSocketCredentialTransform(req));
}

it('emits one rejection and discards headers and body across chunks', async () => {
  const stream = transform([
    'HTTP/1.1 403 private reason\r\nX-Test: SECRET-DUMMY\r\n\r', '\nbody', 'more body',
  ]);
  const rejected = jest.fn();
  stream.on('upgradeRejected', rejected);
  expect((await buffer(stream)).toString()).toBe(
    'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'
  );
  expect(rejected).toHaveBeenCalledTimes(1);
});

it.each([
  ['invalid\r\n\r\n', 'Invalid upstream WebSocket handshake'],
  ['HTTP/1.1 101 OK\r\nSec-WebSocket-Extensions: deflate\r\n\r\n', 'Unrequested upstream WebSocket extension'],
])('rejects an unsupported handshake: %s', async (input, message) => {
  await expect(buffer(transform([input]))).rejects.toThrow(message);
});

it('masks across continuations, emits ping and keeps pong in wire order', async () => {
  const stream = transform([handshake, '\x01\x07SECRET-', Buffer.from([0x89, 1, 65, 0x8a, 1, 66, 0x80]), '\x05DUMMY']);
  const ping = jest.fn();
  stream.on('ping', ping);
  expect(await buffer(stream)).toEqual(Buffer.concat([
    handshake, Buffer.from('\x01\x07*******'), Buffer.from([0x8a, 1, 66, 0x80]), Buffer.from('\x05*****'),
  ]));
  expect(ping).toHaveBeenCalledWith(Buffer.from('A'));
});

it('flushes a pending suffix before close and masks only the close reason', async () => {
  const close = Buffer.from([0x88, 14, 0x03, 0xe8]);
  const prefix = Buffer.concat([handshake, Buffer.from('\x01\x07SECRET-'), close]);
  expect(await buffer(transform([prefix, 'SECRET-', 'DUMMY']))).toEqual(
    Buffer.concat([prefix, Buffer.from('************')])
  );
});

it('allows 64 KiB of framing behind a possible credential but rejects the next pong', async () => {
  const pong = Buffer.concat([Buffer.from([0x8a, 62]), Buffer.alloc(62)]);
  const chunks = [handshake, '\x01\x07SECRET-', ...Array(1024).fill(pong)];
  await expect(buffer(transform(chunks))).resolves.toHaveLength(handshake.length + 9 + 65536);
  await expect(buffer(transform([...chunks, pong]))).rejects.toThrow('Upstream WebSocket pending framing limit exceeded');
});
