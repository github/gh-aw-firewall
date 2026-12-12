import { isUtf8 } from 'buffer';
import { createHash } from 'crypto';
import * as http from 'http';
import type { Duplex } from 'stream';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';

const fields = new Set(['method', 'path', 'query', 'headers', 'body', 'redirect', 'timeoutMs']);
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const reservedHeaders = new Set([
  'host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
  'expect', 'te', 'trailer', 'upgrade', 'forwarded', 'http2-settings',
]);
const maxHeaders = 64;
const maxHeaderBytes = 16 * 1024;
const maxTargetBytes = 8192;
const maxRedirects = 5;

interface Request {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: string;
}

interface Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  bodyEncoding?: 'base64';
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function pairs(value: unknown): [string, string][] {
  if (value === undefined) return [];
  if (!record(value)) throw new Error('Expected a string map');
  return Object.entries(value).map(([name, entry]) => {
    if (typeof entry !== 'string') throw new Error('Expected a string map');
    return [name, entry];
  });
}

function requestHeaders(value: unknown): Record<string, string> {
  const headers = new Map<string, string>();
  let bytes = 0;
  for (const [name, entry] of pairs(value)) {
    const key = name.toLowerCase();
    bytes += Buffer.byteLength(name) + Buffer.byteLength(entry) + 4;
    if (bytes > maxHeaderBytes || headers.size >= maxHeaders) throw new Error('Too many request headers');
    if (reservedHeaders.has(key) || key.startsWith('proxy-') || key.startsWith('x-forwarded-') || headers.has(key)) {
      throw new Error('Reserved or duplicate request header');
    }
    try {
      http.validateHeaderName(name);
      http.validateHeaderValue(name, entry);
    } catch {
      throw new Error('Invalid request header');
    }
    headers.set(key, entry);
  }
  return Object.fromEntries(headers);
}

function target(path: unknown, base: URL, query?: unknown, redirect = false): string {
  if (typeof path !== 'string' || path.length > maxTargetBytes || (!redirect && !path.startsWith('/'))
      || path.startsWith('//') || /[\\#\p{Cc}]/u.test(path)) {
    throw new Error('Invalid server request path');
  }
  let url: URL;
  try {
    url = new URL(path, base);
  } catch {
    throw new Error('Invalid server request URL');
  }
  if (url.protocol !== 'http:' || url.origin !== base.origin || url.username || url.password || url.pathname.startsWith('//')) {
    throw new Error('Server request must stay on the configured origin');
  }
  for (const [name, entry] of pairs(query)) url.searchParams.append(name, entry);
  const result = url.pathname + url.search;
  if (Buffer.byteLength(result) > maxTargetBytes) throw new Error('Server request target too long');
  return result;
}

function digest(value: Request | Response): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class ServerHttpBroker {
  private readonly origin: URL;
  private count = 0;
  private recent: number[] = [];

  constructor(
    private readonly config: EnclaveServerExecutorConfig,
    private readonly connect: (timeoutMs: number) => Duplex,
  ) {
    this.origin = new URL(`http://127.0.0.1:${config.port}`);
  }

  async healthy(): Promise<boolean> {
    try {
      const path = target(this.config.healthcheck, this.origin);
      const result = await this.send({ method: 'GET', path, headers: {} }, Math.min(1000, this.config.requestTimeoutMs));
      return result.status >= 200 && result.status < 300;
    } catch {
      return false;
    }
  }

  async request(input: unknown): Promise<unknown> {
    const start = performance.now();
    if (!record(input) || Object.keys(input).some(key => !fields.has(key))) throw new Error('Invalid server request');
    const { method = 'GET', body, redirect = 'manual', timeoutMs = this.config.requestTimeoutMs } = input;
    if (typeof method !== 'string' || !methods.has(method)) throw new Error('Invalid server request method');
    if (redirect !== 'manual' && redirect !== 'follow' && redirect !== 'error') throw new Error('Invalid redirect policy');
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > this.config.requestTimeoutMs) {
      throw new Error('Invalid server request timeout');
    }
    if (body !== undefined && (typeof body !== 'string' || method === 'GET' || method === 'HEAD'
        || Buffer.byteLength(body) > this.config.maxRequestBytes)) {
      throw new Error('Invalid or oversized server request body');
    }
    const initial = { method, path: target(input.path, this.origin, input.query), headers: requestHeaders(input.headers), body };
    let current: Request = initial;
    for (let redirects = 0; ; redirects++) {
      const now = performance.now();
      const remaining = Math.ceil(start + timeoutMs - now);
      if (remaining <= 0) throw new Error('Server request timed out');
      if (this.count >= this.config.maxRequests) throw new Error('Server request quota exhausted');
      this.recent = this.recent.filter(time => now - time < 1000);
      if (this.recent.length >= this.config.requestsPerSecond) throw new Error('Server request rate exceeded');
      this.recent.push(now);
      this.count++;
      const response = await this.send(current, remaining);
      const location = response.headers.location;
      if (!location || ![301, 302, 303, 307, 308].includes(response.status) || redirect === 'manual') {
        if (!this.config.receipts) return response;
        return {
          ...response,
          receipt: {
            image: this.config.image,
            method: initial.method,
            status: response.status,
            requestSha256: digest(initial),
            responseSha256: digest(response),
          },
        };
      }
      if (redirect === 'error' || redirects >= maxRedirects) throw new Error('Server redirect denied');
      const path = target(location, new URL(current.path, this.origin), undefined, true);
      const get = (response.status === 303 && current.method !== 'HEAD')
        || ([301, 302].includes(response.status) && current.method === 'POST');
      current = get ? { method: 'GET', path, headers: current.headers } : { ...current, path };
    }
  }

  private send(input: Request, timeoutMs: number): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      const headers = {
        ...input.headers,
        connection: 'close',
        ...(input.body !== undefined && { 'content-length': Buffer.byteLength(input.body) }),
      };
      // Omit agent: false: that would install a new Agent instead of using the guest transport.
      const req = http.request({
        hostname: this.origin.hostname, port: this.config.port, method: input.method, path: input.path,
        headers, maxHeaderSize: maxHeaderBytes, createConnection: () => this.connect(timeoutMs),
      });
      const fail = (message: string): void => {
        clearTimeout(timer);
        reject(new Error(message));
        req.destroy();
      };
      const timer = setTimeout(() => fail('Server request timed out'), timeoutMs);
      req.maxHeadersCount = maxHeaders + 1;
      req.on('error', () => fail('Server request failed'));
      req.on('response', res => {
        res.on('error', () => fail('Server response failed'));
        if (res.rawHeaders.length > maxHeaders * 2) return fail('Too many server response headers');
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > this.config.maxResponseBytes) return fail('Server response body too large');
          chunks.push(chunk);
        });
        res.on('end', () => {
          clearTimeout(timer);
          const body = Buffer.concat(chunks);
          resolve({
            status: res.statusCode!,
            headers: res.headers,
            ...(isUtf8(body) ? { body: body.toString('utf8') } : { body: body.toString('base64'), bodyEncoding: 'base64' }),
          });
          req.destroy();
        });
      });
      req.end(input.body);
    });
  }
}
