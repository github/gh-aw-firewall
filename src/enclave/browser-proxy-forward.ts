import * as http from 'http';
import { type BrowserProxyContext, type ExchangeProgress, MAX_HEADERS, MAX_HEADER_BYTES, type UpstreamFailureStage } from './browser-proxy-policy';
import { ServerHttpConnectError } from './server-http';

export class UpstreamFailure extends Error {
  constructor(readonly stage: UpstreamFailureStage) {
    super('upstream_failed');
  }
}

export interface UpstreamResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

export function readRequestBody(req: http.IncomingMessage, timeoutMs: number, limit: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let rejected = false;
    const timer = setTimeout(() => {
      if (rejected) return;
      rejected = true;
      req.pause();
      reject(new Error('timeout'));
    }, timeoutMs);
    req.on('data', (chunk: Buffer) => {
      if (rejected) return;
      total += chunk.length;
      if (total > limit) {
        rejected = true;
        clearTimeout(timer);
        req.resume();
        reject(new Error('request_too_large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      clearTimeout(timer);
      if (!rejected) resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      clearTimeout(timer);
      if (!rejected) {
        rejected = true;
        reject(err);
      }
    });
    req.on('aborted', () => {
      clearTimeout(timer);
      if (!rejected) {
        rejected = true;
        reject(new Error('upstream_failed'));
      }
    });
  });
}

export function forwardToServer(
  ctx: Pick<BrowserProxyContext, 'options' | 'trackSocket'>,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: Buffer,
  timeoutMs: number,
  signal: AbortSignal,
  progress: ExchangeProgress,
  onResponseHeaders?: () => void,
): Promise<UpstreamResponse> {
  const maxResponseBytes = ctx.options.browser.maxResponseBytes;
  const deadline = performance.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('cancelled')); return; }
    const reqHeaders: Record<string, string | number> = {
      ...headers,
      connection: 'close',
      ...(body.length > 0 || (method !== 'GET' && method !== 'HEAD')
        ? { 'content-length': body.length }
        : {}),
    };
    let relaySettlement: Promise<boolean> = Promise.resolve(false);
    progress.stage = 'connect';
    const req = http.request({
      hostname: '127.0.0.1',
      port: ctx.options.server.port,
      method,
      path,
      headers: reqHeaders,
      maxHeaderSize: MAX_HEADER_BYTES,
      createConnection: () => {
        let connection;
        try {
          connection = ctx.options.connect(timeoutMs);
        } catch {
          throw new UpstreamFailure('connect');
        }
        ctx.trackSocket(connection.stream);
        if (connection.ready) {
          void connection.ready.then(
            () => { progress.stage = 'transport'; },
            () => undefined,
          );
        } else {
          progress.stage = 'transport';
        }
        relaySettlement = connection.settled.then(() => false, () => true);
        return connection.stream;
      },
    });
    let finished = false;
    let responseComplete = false;
    const timer = setTimeout(() => finish(new Error('timeout')), timeoutMs);
    const finish = (err?: Error, result?: UpstreamResponse): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      req.destroy();
      if (err) { reject(err); return; }
      if (result) resolve(result);
      else reject(new Error('upstream_failed'));
    };
    const cancel = (): void => finish(new Error('cancelled'));
    signal.addEventListener('abort', cancel, { once: true });
    req.maxHeadersCount = MAX_HEADERS + 1;
    req.on('error', (error: NodeJS.ErrnoException) => {
      if (responseComplete) return;
      if (error instanceof UpstreamFailure) finish(error);
      else if (error instanceof ServerHttpConnectError) finish(new UpstreamFailure('connect'));
      else finish(new UpstreamFailure(error.code?.startsWith('HPE_') ? 'http_response' : 'transport'));
    });
    req.on('response', (res) => {
      progress.stage = 'http_response';
      onResponseHeaders?.();
      res.on('error', () => { if (!responseComplete) finish(new UpstreamFailure('http_response')); });
      if (res.rawHeaders.length > MAX_HEADERS * 2) {
        finish(new UpstreamFailure('http_response'));
        return;
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      res.on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxResponseBytes) {
          finish(new Error('response_too_large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        responseComplete = true;
        progress.stage = 'relay_settlement';
        const result = {
          status: res.statusCode ?? 502,
          headers: res.headers,
          body: Buffer.concat(chunks),
        };
        req.destroy();
        void relaySettlement.then(failed => {
          if (performance.now() >= deadline) finish(new Error('timeout'));
          else if (failed) finish(new UpstreamFailure('relay_settlement'));
          else finish(undefined, result);
        });
      });
    });
    req.end(body.length > 0 ? body : undefined);
  });
}
