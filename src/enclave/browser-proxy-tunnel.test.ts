import { createHash } from 'crypto';
import { createServer } from 'http';
import { Duplex } from 'stream';
import { type BrowserHttpAuditRecord, type BrowserProxyContext, MAX_HEADER_BYTES } from './browser-proxy-policy';
import { attachTunnelHandlers } from './browser-proxy-tunnel';
import { HttpReceiptSigner } from './http-receipt';

const host = '127.0.0.1:8080';
const request = `GET /ws HTTP/1.1\r\nupgrade: websocket\r\nhost: ${host}\r\nconnection: Upgrade\r\n\r\n`;
const switching = 'HTTP/1.1 101 Switching Protocols\r\n\r\n';
const hash = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

function socket() {
  const writes: Buffer[] = [];
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      writes.push(chunk);
      callback();
    },
  });
  return { stream, output: () => Buffer.concat(writes).toString() };
}

function upgrade(target = '/ws') {
  const server = createServer();
  const client = socket();
  const upstream = socket();
  const records: BrowserHttpAuditRecord[] = [];
  const done = jest.fn();
  const connect = jest.fn(() => ({ stream: upstream.stream, settled: Promise.resolve() }));
  attachTunnelHandlers(server, {
    options: {
      runId: 'run',
      server: { port: 8080, image: 'app' } as BrowserProxyContext['options']['server'],
      browser: { maxRequestBytes: 2, maxResponseBytes: 2, requestTimeoutMs: 100 } as BrowserProxyContext['options']['browser'],
      connect,
    },
    expectedHost: host, redactSet: new Set(), signer: new HttpReceiptSigner(),
    trackSocket: jest.fn(), checkQuotaAndRate: jest.fn(), getActionId: () => 'action',
    beginExchange: () => done, recordAudit: entry => records.push(entry),
  });
  server.emit('upgrade', {
    method: 'GET', url: target, headers: { host, upgrade: 'websocket', 'proxy-authorization': 'ignored' },
  }, client.stream, Buffer.from('ab'));
  return { client, upstream, records, done, connect };
}

describe('browser proxy upgrade decisions', () => {
  it('records origin_denied before connecting', () => {
    const { client, records, connect } = upgrade('ws://other.example/ws');
    expect(connect).not.toHaveBeenCalled();
    expect(client.output()).toBe('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nTarget origin denied by browser enclave policy\n');
    expect(records).toEqual([expect.objectContaining({
      decision: 'denied', denyReason: 'origin_denied', status: 403, requestBytes: 2, responseBytes: 0,
    })]);
    expect(records[0].receipt).toBeUndefined();
  });

  it('blocks a fragmented off_origin_redirect and signs all buffered bytes even over the cap', () => {
    const { upstream, client, records } = upgrade();
    const first = 'HTTP/1.1 302 Found\r\nLocation: /safe\r\nLo';
    const last = 'cation: https://other.example/\r\n\r\nbody';
    upstream.stream.emit('data', Buffer.from(first));
    expect(client.output()).toBe('');
    jest.spyOn(upstream.stream, 'destroy').mockImplementationOnce(() => {
      upstream.stream.emit('close');
      return upstream.stream;
    });
    upstream.stream.emit('data', Buffer.from(last));
    expect(client.output()).toBe('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    expect(records[0]).toMatchObject({
      decision: 'denied', denyReason: 'off_origin_redirect', status: 403, upstreamStatus: 302,
      responseBytes: 4, receipt: { status: 302, responseSha256: hash(first + last) },
    });
  });

  it.each(['', '\r\n\r\n'])('preserves oversized header failure with terminator %j', terminator => {
    const { upstream, client, records } = upgrade();
    upstream.stream.emit('data', Buffer.from('x'.repeat(MAX_HEADER_BYTES + 1) + terminator));
    expect(client.output()).toBe(terminator ? '' : 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    expect(records[0]).toMatchObject({ decision: 'error', denyReason: 'upstream_failed', status: 502 });
    expect(records[0].receipt).toBeUndefined();
  });

  it.each(['request_too_large', 'response_too_large'])('excludes the rejected chunk on %s', reason => {
    const { upstream, client, records, done } = upgrade();
    upstream.stream.emit('data', Buffer.from(switching + 'ok'));
    const sender = reason === 'request_too_large' ? client : upstream;
    sender.stream.emit('data', Buffer.from('!'));
    upstream.stream.emit('close');
    client.stream.emit('close');
    expect(upstream.output()).toBe(request + 'ab');
    expect(client.output()).toBe(switching + 'ok');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      decision: 'error', denyReason: reason, status: 101, requestBytes: 2, responseBytes: 2,
      receipt: { status: 101, requestSha256: hash(request + 'ab'), responseSha256: hash(switching + 'ok') },
    });
    expect(done).toHaveBeenCalledTimes(1);
  });

  it.each(['timeout', 'upstream_failed'])('leaves %s unsigned before a response', reason => {
    jest.useFakeTimers();
    try {
      const { upstream, client, records, done } = upgrade();
      if (reason === 'timeout') jest.advanceTimersByTime(100);
      else upstream.stream.emit('error', new Error('failed'));
      expect(client.output()).toBe(reason === 'timeout' ? '' : 'HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      expect(records[0]).toMatchObject({
        decision: 'error', denyReason: reason, status: 502, requestBytes: 2, responseBytes: 0,
      });
      expect(records[0].receipt).toBeUndefined();
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
