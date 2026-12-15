import { randomUUID } from 'crypto';
import { once } from 'events';
import { createServer, type Socket } from 'net';
import { ServerHttpBroker } from './server-http';
import { connectServerVsock } from './server-vsock';

describe('connectServerVsock', () => {
  const path = `./server-vsock-${randomUUID()}.sock`;
  const server = createServer();
  const peers = new Set<Socket>();
  beforeEach(async () => {
    server.on('connection', socket => {
      peers.add(socket);
      socket.on('error', () => socket.destroy());
      socket.once('close', () => peers.delete(socket));
    });
    server.listen(path);
    await once(server, 'listening');
  });
  afterEach(async () => {
    for (const socket of peers) socket.destroy();
    server.removeAllListeners('connection');
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  it('gates HTTP until a fragmented ACK, then relays bytes and closes even if the peer stays open', async () => {
    const broker = new ServerHttpBroker({
      enabled: true, runtime: 'docker', image: `server@sha256:${'a'.repeat(64)}`,
      port: 8080, healthcheck: '/ready', readinessTimeout: 30, writablePaths: [],
      timeout: 60, memoryLimit: '256m', cpuLimit: '1', pidsLimit: 32, tmpfsLimit: '64m',
      maxRequests: 10, requestsPerSecond: 10, maxRequestBytes: 8, maxResponseBytes: 8,
      requestTimeoutMs: 2000, receipts: false,
    }, timeout => connectServerVsock(path, timeout));
    const connected = once(server, 'connection');
    const result = broker.request({ path: '/items' });
    const [peer] = await connected;
    let received = '';
    const requestReceived = new Promise<string>(resolve => {
      peer.on('data', (chunk: Buffer) => {
        received += chunk.toString();
        if (received.includes('GET /items HTTP/1.1\r\n')) resolve(received);
      });
    });
    const [connect] = await once(peer, 'data');
    expect(connect.toString()).toBe('CONNECT 5001\n');
    peer.write('OK ');
    await new Promise(resolve => setImmediate(resolve));
    peer.write('12345\n');
    const request = await requestReceived;
    // The broker sends the remaining request budget, which can drop below 2000ms on a slow runner.
    const budget = Number(/AWF\/1 (\d+)\n/.exec(request)?.[1]);
    expect(budget).toBeGreaterThan(0);
    expect(budget).toBeLessThanOrEqual(2000);
    const closed = once(peer, 'close');
    peer.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok');
    await expect(result).resolves.toMatchObject({ status: 200, body: 'ok' });
    await closed;
  });

  it('preserves bytes following the ACK and reads the reply after a local half-close', async () => {
    server.once('connection', peer => {
      peer.once('data', () => peer.write('OK 4294967294\nfirst'));
      peer.once('end', () => peer.end('last'));
    });
    const { stream, settled } = connectServerVsock(path, 1000);
    stream.end('request');
    let response = '';
    for await (const chunk of stream) response += chunk;
    expect(response).toBe('firstlast');
    await settled;
  });

  it('uses the dedicated guest control port without an HTTP deadline prelude', async () => {
    let received = '';
    server.once('connection', peer => {
      peer.on('data', chunk => {
        received += chunk.toString();
        if (received === 'CONNECT 5002\n') peer.write('OK 123\n');
      });
      peer.once('end', () => peer.end('OK\n'));
    });
    const { stream, settled } = connectServerVsock(path, 1000, 5002);
    stream.end('SHUTDOWN\n');
    let response = '';
    for await (const chunk of stream) response += chunk.toString();
    await settled;
    expect(received).toBe('CONNECT 5002\nSHUTDOWN\n');
    expect(response).toBe('OK\n');
  });

  it.each([
    'ERR\n', 'OK 0\n', 'OK 1\r\n', 'OK 4294967296\n', 'OK 1 extra\n',
    'OK 12345678901', 'OK 123', Buffer.from([0xcf, 75, 32, 49, 10]),
  ])('rejects malformed, oversized or incomplete ACK %p without sending HTTP', async reply => {
    let received = '';
    server.once('connection', peer => {
      peer.on('data', chunk => { received += chunk; });
      peer.once('data', () => peer.end(reply));
    });
    const { stream, settled } = connectServerVsock(path, 1000);
    const error = once(stream, 'error');
    stream.write('request');
    await expect(settled).rejects.toThrow(/handshake$/);
    await error;
    expect(received).toBe('CONNECT 5001\n');
  });

  it('times out a stalled handshake', async () => {
    const { stream, settled } = connectServerVsock(path, 50);
    const error = once(stream, 'error');
    await expect(settled).rejects.toThrow(/timed out/);
    await error;
  });

  it('reports connection failure without exposing the socket path', async () => {
    const { stream, settled } = connectServerVsock(`${path}.missing`, 1000);
    const error = once(stream, 'error');
    await expect(settled).rejects.toThrow(/^Server vsock transport failed$/);
    expect((await error)[0].message).not.toContain(path);
  });

  it('reports a missing shutdown socket through settled alone without crashing', async () => {
    const { stream, settled } = connectServerVsock(`${path}.missing`, 1000, 5002);
    stream.end('SHUTDOWN\n');
    await expect(settled).rejects.toThrow(/^Server vsock transport failed$/);
  });

  it('settles promptly on cancellation before the ACK', async () => {
    const { stream, settled } = connectServerVsock(path, 10000);
    stream.write('request');
    const [peer] = await once(server, 'connection');
    await once(peer, 'data');
    const closed = once(peer, 'close');
    stream.destroy();
    await settled;
    await closed;
  });
});
