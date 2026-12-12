import { createHash } from 'crypto';
import { Duplex, PassThrough } from 'stream';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';
import { ServerHttpBroker, ServerHttpBrokerError } from './server-http';

const config: EnclaveServerExecutorConfig = {
  enabled: true, runtime: 'docker', image: `server@sha256:${'a'.repeat(64)}`,
  port: 8080, healthcheck: '/ready', readinessTimeout: 30, writablePaths: [],
  timeout: 60, memoryLimit: '256m', cpuLimit: '1', pidsLimit: 32, tmpfsLimit: '64m',
  maxRequests: 10, requestsPerSecond: 10, maxRequestBytes: 8, maxResponseBytes: 8,
  requestTimeoutMs: 2000, receipts: false,
};

const ok = 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok';
const redirect = (location: string): string =>
  `HTTP/1.1 303 See Other\r\nLocation: ${location}\r\nContent-Length: 0\r\n\r\n`;

// Match the broker's child-process transport, not a net.Socket.
function fixture(
  replies: (string | Buffer)[],
  options: Partial<EnclaveServerExecutorConfig> = {},
  deferredSettlementIndexes: number[] = [],
) {
  const requests: string[][] = [];
  const transports: Duplex[] = [];
  const settlements: Array<() => void> = [];
  const connect = jest.fn((_timeoutMs: number) => {
    const index = transports.length;
    const readable = new PassThrough();
    const writable = new PassThrough();
    const parts: string[] = [];
    requests.push(parts);
    writable.on('data', chunk => parts.push(chunk.toString('latin1')));
    const reply = replies.shift();
    if (reply) setImmediate(() => readable.end(reply));
    const transport = Duplex.from({ readable, writable } as unknown as Parameters<typeof Duplex.from>[0]);
    let resolveSettlement!: () => void;
    const settled = new Promise<void>(resolve => {
      resolveSettlement = () => resolve();
    });
    settlements.push(resolveSettlement);
    if (!deferredSettlementIndexes.includes(index)) transport.once('close', resolveSettlement);
    transports.push(transport);
    // Node supports stream pairs, but @types/node only models Web stream pairs.
    return { stream: transport, settled };
  });
  return {
    broker: new ServerHttpBroker({ ...config, ...options }, connect),
    requests,
    connect,
    transports,
    settlements,
  };
}

describe('ServerHttpBroker', () => {
  it('uses the guest transport, encodes query and body, and returns bounded receipts', async () => {
    const { broker, requests } = fixture([ok], { receipts: true });
    const result = await broker.request({
      method: 'POST', path: '/items?existing=a%20b%2f', query: { q: 'a&b' },
      headers: { 'X-Name': 'value' }, body: 'é',
    });
    const raw = requests[0].join('');
    expect(raw).toContain('POST /items?existing=a%20b%2f&q=a%26b HTTP/1.1\r\n');
    expect(raw).toContain('Host: 127.0.0.1:8080\r\n');
    expect(raw).toContain('x-name: value\r\n');
    expect(raw).toContain('content-length: 2\r\n');
    expect(raw.endsWith(`\r\n\r\n${Buffer.from('é').toString('latin1')}`)).toBe(true);
    expect(result).not.toHaveProperty('bodyEncoding');
    expect(result).toMatchObject({
      status: 200, headers: { 'content-length': '2' }, body: 'ok',
      receipt: {
        image: config.image,
        method: 'POST',
        status: 200,
        requestSha256: createHash('sha256').update(JSON.stringify({
          method: 'POST', path: '/items?existing=a%20b%2f&q=a%26b', headers: { 'x-name': 'value' }, body: 'é',
        })).digest('hex'),
        responseSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    });
  });

  it('sends exact decoded bytes at the limit and hashes the canonical request', async () => {
    const bytes = Buffer.from([255, 0, 128, 13, 10, 1, 2, 3]);
    const reply = Buffer.concat([Buffer.from('HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\n'), bytes]);
    const { broker, requests } = fixture([reply, reply], { receipts: true });
    const input = { method: 'POST', path: '/', headers: {}, body: bytes.toString('base64'), bodyEncoding: 'base64' };
    const result = await broker.request(input);
    expect(await broker.request(input)).toEqual(result);
    expect(result).toMatchObject({
      body: input.body, bodyEncoding: 'base64',
      receipt: { requestSha256: createHash('sha256').update(JSON.stringify(input)).digest('hex') },
    });
    const raw = requests[0].join('');
    expect(raw).toContain('content-length: 8\r\n');
    expect(raw.endsWith(`\r\n\r\n${bytes.toString('latin1')}`)).toBe(true);
  });

  it('preserves raw targets only on request and appends encoded query parameters', async () => {
    const { broker, requests } = fixture([ok, ok]);
    const input = { path: '/a/./b/../c?x=%2f', query: { q: 'a&b' } };
    await broker.request(input);
    await broker.request({ ...input, rawPath: true });
    expect(requests[0].join('')).toContain('GET /a/c?x=%2f&q=a%26b HTTP/1.1');
    expect(requests[1].join('')).toContain('GET /a/./b/../c?x=%2f&q=a%26b HTTP/1.1');
  });

  it('forwards raw targets whose normalized pathname starts with two slashes', async () => {
    const { broker, requests, connect } = fixture([ok]);
    await broker.request({ path: '/a/..//file?x=1', rawPath: true, query: { q: 'a&b' } });
    expect(requests[0].join('')).toContain('GET /a/..//file?x=1&q=a%26b HTTP/1.1');
    await expect(broker.request({ path: '/a/..//file' })).rejects.toMatchObject({ reason: 'invalid_request' });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed encodings and unsafe raw targets before connecting', async () => {
    const { broker, connect } = fixture([]);
    const binary = { method: 'POST', path: '/', bodyEncoding: 'base64' };
    for (const input of [
      binary, { ...binary, bodyEncoding: 'utf8' }, { ...binary, bodyEncoding: 'hex', body: 'ff' },
      ...['YQ', 'YR==', 'YQ==\n', '-_==', '!', 'AAAAAAAAAAAA'].map(body => ({ ...binary, body })),
      ...['GET', 'HEAD'].map(method => ({ ...binary, method, body: 'YQ==' })),
      { path: '/', rawPath: 1 },
      ...['//other', 'http://other', '/\\other', '/#', '/a b', '/\r\n', '/\u0085', '/./'.repeat(3000)]
        .map(path => ({ path, rawPath: true })),
    ]) await expect(broker.request(input)).rejects.toMatchObject({ reason: 'invalid_request' });
    expect(connect).not.toHaveBeenCalled();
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
      { path: '/', query: { bad: 1 } }, { path: '/', headers: { Host: '' } },
      { path: '/', headers: { Host: 'bad host' } },
      { path: '/', headers: { 'Proxy-Authorization': 'Basic x' } },
      { path: '/', headers: { 'Transfer-Encoding': 'chunked' } }, { path: '/', headers: { x: 'a\r\nb' } },
      { path: '/', headers: { x: 'a'.repeat(16384) } }, { path: '/', redirect: true },
      { path: '/', timeoutMs: 2001 }, { path: '/', method: 'POST', body: 'é'.repeat(5) },
    ]) await expect(broker.request(input)).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it('forwards valid Host, Forwarded, and X-Forwarded-* headers over the guest transport', async () => {
    const { broker, requests } = fixture([ok]);
    await expect(broker.request({
      path: '/vhost',
      headers: {
        Host: 'app.example.test:8443',
        Forwarded: 'for=192.0.2.1;proto=https;host=app.example.test',
        'X-Forwarded-For': '192.0.2.1',
        'X-Forwarded-Proto': 'https',
        'X-Forwarded-Host': 'app.example.test',
      },
    })).resolves.toMatchObject({ status: 200, body: 'ok' });
    const raw = requests[0].join('');
    expect(raw).toContain('host: app.example.test:8443\r\n');
    expect(raw).toContain('forwarded: for=192.0.2.1;proto=https;host=app.example.test\r\n');
    expect(raw).toContain('x-forwarded-for: 192.0.2.1\r\n');
    expect(raw).toContain('x-forwarded-proto: https\r\n');
    expect(raw).toContain('x-forwarded-host: app.example.test\r\n');
  });

  it('follows redirects without fragments and strips body headers when converting methods', async () => {
    const { broker, requests } = fixture([redirect('/a/next?keep=a%2Fb#section'), ok], { maxRequests: 2 });
    const result = await broker.request({
      path: '/a/start?existing=a%20b', method: 'POST', body: 'x',
      headers: { 'Content-Type': 'text/plain', 'Content-Encoding': 'identity', 'X-Name': 'value' },
      redirect: 'follow',
    });
    expect(result).not.toHaveProperty('receipt');
    expect(requests[1].join('')).toContain('GET /a/next?keep=a%2Fb HTTP/1.1');
    expect(requests[1].join('')).not.toMatch(/content-(?:type|encoding):/i);
    expect(requests[1].join('')).toContain('x-name: value\r\n');
    expect(requests[1].join('')).not.toContain('\r\n\r\nx');
    await expect(broker.request({ path: '/' })).rejects.toMatchObject({ reason: 'quota_exhausted' });
  });

  it('does not follow off-origin redirects or redirects without explicit permission', async () => {
    const { broker, connect } = fixture([redirect('/next'), redirect('/next'), redirect('http://127.0.0.1:8081/')]);
    await expect(broker.request({ path: '/' })).resolves.toMatchObject({ status: 303 });
    await expect(broker.request({ path: '/', redirect: 'error' })).rejects.toThrow(/redirect/);
    const offOrigin = broker.request({ path: '/', redirect: 'follow' });
    await expect(offOrigin).rejects.toThrow(/origin/);
    await expect(offOrigin).rejects.toMatchObject({ reason: 'invalid_request' });
    expect(connect).toHaveBeenCalledTimes(3);
  });

  it('rejects redirects whose normalized pathname starts with two slashes', async () => {
    const { broker, connect } = fixture([redirect('/a/..//file')]);
    await expect(broker.request({ path: '/', redirect: 'follow' }))
      .rejects.toMatchObject({ reason: 'invalid_request' });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('uses one deadline for the entire redirect chain', async () => {
    const { broker, connect } = fixture([redirect('/next'), ok]);
    const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
    try {
      const pending = broker.request({ path: '/', redirect: 'follow', timeoutMs: 500 });
      clock.mockReturnValue(501);
      await expect(pending).rejects.toMatchObject({ reason: 'timeout' });
      expect(connect).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps health checks outside the rate and request quotas', async () => {
    const oversizedHealth = 'HTTP/1.1 200 OK\r\nContent-Length: 9\r\n\r\n123456789';
    const { broker, connect, requests } = fixture([oversizedHealth, ok, ok], {
      requestsPerSecond: 1, maxRequests: 2,
    });
    await expect(broker.healthy()).resolves.toBe(true);
    expect(requests[0].join('')).toContain('GET /ready HTTP/1.1');
    expect(connect).toHaveBeenCalledWith(1000);
    await broker.request({ path: '/' });
    await expect(broker.request({ path: '/' })).rejects.toMatchObject({ reason: 'rate_limited' });
  });

  it('waits for relay process settlement after a successful response', async () => {
    const { broker, transports, settlements } = fixture([ok], {}, [0]);
    let completed = false;
    const pending = broker.request({ path: '/' }).then(result => {
      completed = true;
      return result;
    });
    await new Promise<void>(resolve => {
      if (transports[0].closed) resolve();
      else transports[0].once('close', resolve);
    });
    expect(completed).toBe(false);
    settlements[0]();
    await expect(pending).resolves.toMatchObject({ status: 200, body: 'ok' });
    expect(completed).toBe(true);
  });

  it('honors cancellation while waiting for relay process settlement', async () => {
    const { broker, transports, settlements } = fixture([ok], {}, [0]);
    const controller = new AbortController();
    const pending = broker.request({ path: '/' }, controller.signal);
    await new Promise<void>(resolve => {
      if (transports[0].closed) resolve();
      else transports[0].once('close', resolve);
    });
    controller.abort();
    settlements[0]();
    await expect(pending).rejects.toMatchObject({ reason: 'cancelled' });
  });

  it('cancels the active relay after a redirect and settles with a typed error', async () => {
    const { broker, requests, connect, transports, settlements } = fixture([redirect('/next')], {}, [1]);
    const controller = new AbortController();
    let completed = false;
    const pending = broker.request({ path: '/', redirect: 'follow' }, controller.signal).finally(() => {
      completed = true;
    });
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('Second redirect hop was not opened')), 1000);
      const check = (): void => {
        if (requests.length === 2) {
          clearTimeout(deadline);
          resolve();
        } else {
          setImmediate(check);
        }
      };
      check();
    });
    const relayClosed = new Promise<void>(resolve => {
      if (transports[1].closed) resolve();
      else transports[1].once('close', resolve);
    });
    controller.abort();
    await relayClosed;
    expect(completed).toBe(false);
    settlements[1]();
    await expect(pending).rejects.toBeInstanceOf(ServerHttpBrokerError);
    await expect(pending).rejects.toMatchObject({
      name: 'ServerHttpBrokerError', reason: 'cancelled',
    });
    expect(connect).toHaveBeenCalledTimes(2);
    expect(transports[0].destroyed).toBe(true);
    expect(transports[1].destroyed).toBe(true);
    expect(transports[1].closed).toBe(true);
  });

  it('bounds the response stream, header count, and time waiting for the guest', async () => {
    const { broker } = fixture([
      'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n9\r\n123456789\r\n0\r\n\r\n',
      `HTTP/1.1 200 OK\r\n${'X-Example: a\r\n'.repeat(65)}Content-Length: 0\r\n\r\n`,
    ]);
    await expect(broker.request({ path: '/' })).rejects.toMatchObject({ reason: 'response_too_large' });
    await expect(broker.request({ path: '/' })).rejects.toMatchObject({ reason: 'request_failed' });
    await expect(broker.request({ path: '/', timeoutMs: 30 })).rejects.toThrow(/timed out/);
  });
});
