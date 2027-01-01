import { isUtf8 } from 'buffer';
import { createHash } from 'crypto';
import * as http from 'http';
import type { Duplex } from 'stream';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';

const fields = new Set(['method', 'path', 'rawPath', 'query', 'headers', 'body', 'bodyEncoding', 'redirect', 'timeoutMs']);
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const reservedHeaders = new Set([
  'content-length', 'transfer-encoding', 'connection', 'keep-alive',
  'expect', 'te', 'trailer', 'upgrade', 'http2-settings',
]);
const maxHeaders = 64;
const maxHeaderBytes = 16 * 1024;
const maxTargetBytes = 8192;
const maxRedirects = 5;

export type ServerHttpBrokerErrorReason =
  | 'invalid_request'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'timeout'
  | 'cancelled'
  | 'response_too_large'
  | 'request_failed';

const brokerErrorMessages: Record<ServerHttpBrokerErrorReason, string> = {
  invalid_request: 'Invalid server request, denied redirect, or origin mismatch',
  rate_limited: 'Server request rate exceeded',
  quota_exhausted: 'Server request quota exhausted',
  timeout: 'Server request timed out',
  cancelled: 'Server request cancelled',
  response_too_large: 'Server response body too large',
  request_failed: 'Server request failed (response headers or transport)',
};

export class ServerHttpBrokerError extends Error {
  constructor(readonly reason: ServerHttpBrokerErrorReason) {
    super(brokerErrorMessages[reason]);
    this.name = 'ServerHttpBrokerError';
  }
}

export class ServerHttpConnectError extends Error {}

export interface ServerHttpConnectResult {
  stream: Duplex;
  /** Resolves once transport-specific handshakes allow request bytes to flow. */
  ready?: Promise<void>;
  settled: Promise<void>;
}

interface Request {
  method: string;
  path: string;
  headers: Record<string, string>;
  body?: Buffer;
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
    if (reservedHeaders.has(key) || key.startsWith('proxy-') || headers.has(key)) {
      throw new Error('Reserved or duplicate request header');
    }
    if (key === 'host' && (entry.length === 0 || /\s/.test(entry))) {
      throw new Error('Invalid Host header');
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

function target(path: unknown, base: URL, query?: unknown, mode: 'normalized' | 'raw' | 'redirect' = 'normalized'): string {
  const redirect = mode === 'redirect';
  if (typeof path !== 'string' || path.length > maxTargetBytes || (!redirect && !path.startsWith('/'))
      || (mode === 'raw' && /[^\x21-\x7e]/.test(path))
      || path.startsWith('//') || /[\\\p{Cc}]/u.test(path) || (!redirect && path.includes('#'))) {
    throw new Error('Invalid server request path');
  }
  let url: URL;
  try {
    url = new URL(path, base);
  } catch {
    throw new Error('Invalid server request URL');
  }
  if (url.protocol !== 'http:' || url.origin !== base.origin || url.username || url.password
      || (mode !== 'raw' && url.pathname.startsWith('//'))) {
    throw new Error('Server request must stay on the configured origin');
  }
  const additions = new URLSearchParams();
  for (const [name, entry] of pairs(query)) additions.append(name, entry);
  const addedQuery = additions.toString();
  const resource = mode === 'raw' ? path : url.pathname + url.search;
  const separator = url.search ? '&' : resource.endsWith('?') ? '' : '?';
  const result = resource + (addedQuery ? separator + addedQuery : '');
  if (Buffer.byteLength(result) > maxTargetBytes) throw new Error('Server request target too long');
  return result;
}

function digest(value: object): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export class ServerHttpBroker {
  private readonly origin: URL;
  private count = 0;
  private recent: number[] = [];

  constructor(
    private readonly config: EnclaveServerExecutorConfig,
    private readonly connect: (timeoutMs: number) => ServerHttpConnectResult,
  ) {
    this.origin = new URL(`http://127.0.0.1:${config.port}`);
  }

  async healthy(): Promise<boolean> {
    try {
      const path = target(this.config.healthcheck, this.origin);
      const result = await this.send(
        { method: 'GET', path, headers: {} }, Math.min(1000, this.config.requestTimeoutMs), false,
      );
      return result.status >= 200 && result.status < 300;
    } catch {
      return false;
    }
  }

  async request(input: unknown, signal?: AbortSignal): Promise<unknown> {
    try {
      return await this.requestInternal(input, signal);
    } catch (error) {
      if (error instanceof ServerHttpBrokerError) throw error;
      throw new ServerHttpBrokerError('invalid_request');
    }
  }

  private async requestInternal(input: unknown, signal?: AbortSignal): Promise<unknown> {
    const start = performance.now();
    if (!record(input) || Object.keys(input).some(key => !fields.has(key))) throw new Error('Invalid server request');
    const { method = 'GET', body, bodyEncoding, rawPath = false, redirect = 'manual', timeoutMs = this.config.requestTimeoutMs } = input;
    if (typeof rawPath !== 'boolean') throw new Error('Invalid raw path option');
    if (typeof method !== 'string' || !methods.has(method)) throw new Error('Invalid server request method');
    if (redirect !== 'manual' && redirect !== 'follow' && redirect !== 'error') throw new Error('Invalid redirect policy');
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > this.config.requestTimeoutMs) {
      throw new Error('Invalid server request timeout');
    }
    let decoded: Buffer | undefined;
    if (body !== undefined || bodyEncoding !== undefined) {
      if (typeof body !== 'string' || method === 'GET' || method === 'HEAD'
          || (bodyEncoding !== undefined && bodyEncoding !== 'utf8' && bodyEncoding !== 'base64')) {
        throw new Error('Invalid server request body');
      }
      decoded = Buffer.from(body, bodyEncoding ?? 'utf8');
      if (decoded.length > this.config.maxRequestBytes || (bodyEncoding === 'base64' && decoded.toString('base64') !== body)) {
        throw new Error('Invalid or oversized server request body');
      }
    }
    const initial = {
      method, path: target(input.path, this.origin, input.query, rawPath ? 'raw' : 'normalized'),
      headers: requestHeaders(input.headers), body, bodyEncoding,
    };
    let current: Request = { method, path: initial.path, headers: initial.headers, body: decoded };
    for (let redirects = 0; ; redirects++) {
      if (signal?.aborted) throw new ServerHttpBrokerError('cancelled');
      const now = performance.now();
      const remaining = Math.ceil(start + timeoutMs - now);
      if (remaining <= 0) throw new ServerHttpBrokerError('timeout');
      if (this.count >= this.config.maxRequests) throw new ServerHttpBrokerError('quota_exhausted');
      this.recent = this.recent.filter(time => now - time < 1000);
      if (this.recent.length >= this.config.requestsPerSecond) throw new ServerHttpBrokerError('rate_limited');
      this.recent.push(now);
      this.count++;
      let response: Response;
      try {
        response = await this.send(current, remaining, true, signal);
      } catch (error) {
        if (error instanceof ServerHttpBrokerError) throw error;
        throw new ServerHttpBrokerError('request_failed');
      }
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
      if (redirect === 'error' || redirects >= maxRedirects) throw new ServerHttpBrokerError('invalid_request');
      const path = target(location, new URL(current.path, this.origin), undefined, 'redirect');
      const get = (response.status === 303 && current.method !== 'HEAD')
        || ([301, 302].includes(response.status) && current.method === 'POST');
      if (get) {
        const headers = Object.fromEntries(
          Object.entries(current.headers).filter(([name]) => !name.startsWith('content-') && name !== 'digest'),
        );
        current = { method: 'GET', path, headers };
      } else {
        current = { ...current, path };
      }
    }
  }

  private send(
    input: Request,
    timeoutMs: number,
    captureBody = true,
    signal?: AbortSignal,
  ): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new ServerHttpBrokerError('cancelled'));
        return;
      }
      const headers = {
        ...input.headers,
        connection: 'close',
        ...(input.body !== undefined && { 'content-length': input.body.length }),
      };
      let relaySettlement: Promise<boolean> = Promise.resolve(false);
      // Omit agent: false: that would install a new Agent instead of using the guest transport.
      const req = http.request({
        hostname: this.origin.hostname, port: this.config.port, method: input.method, path: input.path,
        headers, maxHeaderSize: maxHeaderBytes, createConnection: () => {
          const connection = this.connect(timeoutMs);
          relaySettlement = connection.settled.then(() => false, () => true);
          return connection.stream;
        },
      });
      let finished = false;
      let finalError: ServerHttpBrokerError | undefined;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
      };
      const finish = (error?: ServerHttpBrokerError, response?: Response): void => {
        if (finished) return;
        finished = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        finalError = error;
        if (error) signal?.removeEventListener('abort', onAbort);
        req.destroy();
        void relaySettlement.then(failed => {
          cleanup();
          if (finalError) reject(finalError);
          else if (failed || !response) reject(new ServerHttpBrokerError('request_failed'));
          else resolve(response);
        });
      };
      const fail = (reason: ServerHttpBrokerErrorReason): void => finish(new ServerHttpBrokerError(reason));
      const onAbort = (): void => {
        if (finished) finalError ??= new ServerHttpBrokerError('cancelled');
        else fail('cancelled');
      };
      timer = setTimeout(() => fail('timeout'), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      req.maxHeadersCount = maxHeaders + 1;
      req.on('error', () => fail('request_failed'));
      req.on('response', res => {
        res.on('error', () => fail('request_failed'));
        if (res.rawHeaders.length > maxHeaders * 2) return fail('request_failed');
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on('data', (chunk: Buffer) => {
          if (captureBody) {
            bytes += chunk.length;
            if (bytes > this.config.maxResponseBytes) return fail('response_too_large');
            chunks.push(chunk);
          }
        });
        res.on('end', () => {
          if (finished) return;
          const body = Buffer.concat(chunks);
          finish(undefined, {
            status: res.statusCode!,
            headers: res.headers,
            ...(isUtf8(body) ? { body: body.toString('utf8') } : { body: body.toString('base64'), bodyEncoding: 'base64' }),
          });
        });
      });
      req.end(input.body);
    });
  }
}
