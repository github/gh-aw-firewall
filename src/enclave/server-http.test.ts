import { Duplex, PassThrough } from 'stream';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';
import { ServerHttpBroker } from './server-http';

const config: EnclaveServerExecutorConfig = {
  enabled: true, runtime: 'docker', image: `server@sha256:${'a'.repeat(64)}`,
  port: 8080, healthcheck: '/ready', timeout: 60, memoryLimit: '256m', cpuLimit: '1', pidsLimit: 32,
  maxRequests: 10, requestsPerSecond: 10, maxRequestBytes: 8, maxResponseBytes: 8,
  requestTimeoutMs: 2000, receipts: false,
};

const ok = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok';
const redirect = (location: string): string =>
  `HTTP/1.1 303 See Other\r\nLocation: ${location}\r\nContent-Length: 0\r\n\r\n`;

// Match the broker's child-process transport, not a net.Socket.
function fixture(replies: (string | Buffer)[], options: Partial<EnclaveServerExecutorConfig> = {}) {
  const requests: string[][] = [];
  const connect = jest.fn((_timeoutMs: number) => {
    const readable = new PassThrough();
    const writable = new PassThrough();
    const parts: string[] = [];
    requests.push(parts);
    writable.on('data', chunk => parts.push(chunk.toString()));
    const reply = replies.shift();
    if (reply) setImmediate(() => readable.end(reply));
    // Node supports stream pairs, but @types/node only models Web stream pairs.
    return Duplex.from({ readable, writable } as unknown as Parameters<typeof Duplex.from>[0]);
  });
  return { broker: new ServerHttpBroker({ ...config, ...options }, connect), requests, connect };
}

describe('ServerHttpBroker', () => {
  it('uses the guest transport, encodes query and body, and returns bounded receipts', async () => {
    const { broker, requests } = fixture([ok], { receipts: true });
    const result = await broker.request({
      method: 'POST', path: '/items', query: { q: 'a&b' }, headers: { 'X-Name': 'value' }, body: 'é',
    });
    const raw = requests[0].join('');
    expect(raw).toContain('POST /items?q=a%26b HTTP/1.1\r\n');
    expect(raw).toContain('Host: 127.0.0.1:8080\r\n');
    expect(raw).toContain('x-name: value\r\n');
    expect(raw).toContain('content-length: 2\r\n');
    expect(raw).toMatch(/\r\n\r\né$/);
    expect(result).not.toHaveProperty('bodyEncoding');
    expect(result).toMatchObject({
      status: 200, headers: { 'content-length': '2' }, body: 'ok',
      receipt: {
        image: config.image,
        method: 'POST',
        status: 200,
        requestSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        responseSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
  });

  it('preserves non-UTF8 response bytes and records the final status after redirects', async () => {
    const bytes = Buffer.from([0xff, 0x00, 0x80]);
    const reply = Buffer.concat([Buffer.from('HTTP/1.1 201 Created\r\nContent-Length: 3\r\n\r\n'), bytes]);
    const { broker } = fixture([redirect('/result'), reply], { receipts: true });
    await expect(broker.request({ path: '/', method: 'POST', redirect: 'follow' })).resolves.toMatchObject({
      body: bytes.toString('base64'), bodyEncoding: 'base64',
      receipt: { method: 'POST', status: 201 },
    });
  });

  it('rejects invalid arguments before opening the transport', async () => {
    const { broker, connect } = fixture([]);
    for (const input of [
      null, [], {}, { path: '/', port: 80 }, { path: 'http://localhost/' }, { path: '//example.org' },
      { path: '/\\example.org' }, { path: '/#frag' }, { path: '/', method: 'CONNECT' },
      { path: '/', query: { bad: 1 } }, { path: '/', headers: { Host: 'example.org' } },
      { path: '/', headers: { 'Transfer-Encoding': 'chunked' } }, { path: '/', headers: { x: 'a\r\nb' } },
      { path: '/', headers: { x: 'a'.repeat(16384) } }, { path: '/', redirect: true },
      { path: '/', timeoutMs: 2001 }, { path: '/', method: 'POST', body: 'é'.repeat(5) },
    ]) await expect(broker.request(input)).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it('follows relative redirects with 303 method conversion and charges each hop', async () => {
    const { broker, requests } = fixture([redirect('next'), ok], { maxRequests: 2 });
    const result = await broker.request({ path: '/a/start', method: 'POST', body: 'x', redirect: 'follow' });
    expect(result).not.toHaveProperty('receipt');
    expect(requests[1].join('')).toContain('GET /a/next HTTP/1.1');
    await expect(broker.request({ path: '/' })).rejects.toThrow(/quota/);
  });

  it('does not follow off-origin redirects or redirects without explicit permission', async () => {
    const { broker, connect } = fixture([redirect('/next'), redirect('/next'), redirect('http://127.0.0.1:8081/')]);
    await expect(broker.request({ path: '/' })).resolves.toMatchObject({ status: 303 });
    await expect(broker.request({ path: '/', redirect: 'error' })).rejects.toThrow(/redirect/);
    await expect(broker.request({ path: '/', redirect: 'follow' })).rejects.toThrow(/origin/);
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it('uses one deadline for the entire redirect chain', async () => {
    const { broker, connect } = fixture([redirect('/next'), ok]);
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const pending = broker.request({ path: '/', redirect: 'follow', timeoutMs: 500 });
      clock.mockReturnValue(501);
      await expect(pending).rejects.toThrow(/timed out/);
      expect(connect).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps health checks outside the rate and request quotas', async () => {
    const { broker, connect, requests } = fixture([ok, ok], { requestsPerSecond: 1, maxRequests: 2 });
    await expect(broker.healthy()).resolves.toBe(true);
    expect(requests[0].join('')).toContain('GET /ready HTTP/1.1');
    expect(connect).toHaveBeenCalledWith(1000);
    await broker.request({ path: '/' });
    await expect(broker.request({ path: '/' })).rejects.toThrow(/rate/);
  });

  it('bounds the response stream, header count, and time waiting for the guest', async () => {
    const { broker } = fixture([
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n9\r\n123456789\r\n0\r\n\r\n',
      `HTTP/1.1 200 OK\r\n${'X-Example: a\r\n'.repeat(65)}Content-Length: 0\r\n\r\n`,
    ]);
    await expect(broker.request({ path: '/' })).rejects.toThrow(/body too large/);
    await expect(broker.request({ path: '/' })).rejects.toThrow(/headers/);
    await expect(broker.request({ path: '/', timeoutMs: 30 })).rejects.toThrow(/timed out/);
  });
});
