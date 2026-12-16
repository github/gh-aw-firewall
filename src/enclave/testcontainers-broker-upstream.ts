import * as http from 'http';
import { URL } from 'url';

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;

export function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export class DockerUpstream {
  constructor(
    private readonly endpoint: string,
    private readonly recordReceipt: (action: string, detail: Record<string, unknown>) => void,
  ) {}

  deny(res: http.ServerResponse, reason: string, status = 403): void {
    this.recordReceipt('denied', { status, reason });
    sendJson(res, status, { message: `AWF testcontainers broker denied: ${reason}` });
  }

  private upstreamRequestOptions(
    method: string,
    targetPath: string,
    headers: http.IncomingHttpHeaders,
  ): http.RequestOptions {
    const cleanedHeaders: http.OutgoingHttpHeaders = { ...headers };
    delete cleanedHeaders.host;
    delete cleanedHeaders['content-length'];
    if (this.endpoint.startsWith('unix://')) {
      return {
        socketPath: this.endpoint.slice('unix://'.length),
        method,
        path: targetPath,
        headers: cleanedHeaders,
      };
    }
    const parsed = new URL(this.endpoint);
    return {
      hostname: parsed.hostname,
      port: Number(parsed.port || 2375),
      method,
      path: targetPath,
      headers: cleanedHeaders,
    };
  }

  async callUpstreamJson(
    method: string,
    targetPath: string,
    body?: unknown,
    timeoutMs = 30_000,
  ): Promise<{ status: number; headers: http.IncomingHttpHeaders; data: any; raw: string }> {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const headers: http.IncomingHttpHeaders = payload !== undefined
      ? { 'content-type': 'application/json' }
      : {};
    const reqOpts = this.upstreamRequestOptions(method, targetPath, headers);
    if (payload !== undefined) {
      reqOpts.headers = { ...reqOpts.headers, 'content-length': Buffer.byteLength(payload) };
    }

    return new Promise((resolve, reject) => {
      const upstream = http.request(reqOpts, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data: any = undefined;
          try {
            data = raw.length > 0 ? JSON.parse(raw) : undefined;
          } catch {
            data = raw;
          }
          resolve({ status: res.statusCode ?? 500, headers: res.headers, data, raw });
        });
      });
      upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('Upstream Docker timeout')));
      upstream.on('error', reject);
      if (payload !== undefined) upstream.write(payload);
      upstream.end();
    });
  }

  pipeUpstream(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    targetPath: string,
    timeoutMs?: number,
    maxBodyBytes?: number,
  ): void {
    const reqOpts = this.upstreamRequestOptions(req.method || 'GET', targetPath, req.headers);
    if (req.headers['content-length']) {
      reqOpts.headers = { ...reqOpts.headers, 'content-length': req.headers['content-length'] };
    }
    const upstream = http.request(reqOpts, (upRes) => {
      res.writeHead(upRes.statusCode ?? 502, upRes.headers);
      res.flushHeaders();
      upRes.pipe(res);
    });
    if (timeoutMs) {
      upstream.setTimeout(timeoutMs, () => upstream.destroy(new Error('Upstream Docker timeout')));
    }
    upstream.on('error', (err) => {
      if (!res.headersSent) {
        sendJson(res, 502, { message: `AWF testcontainers broker upstream error: ${err.message}` });
      } else {
        res.end();
      }
    });
    if (maxBodyBytes !== undefined) {
      let seen = 0;
      req.on('data', (chunk: Buffer) => {
        seen += chunk.length;
        if (seen > maxBodyBytes) {
          upstream.destroy();
          if (!res.headersSent) this.deny(res, `request body exceeds ${maxBodyBytes} bytes`, 413);
        }
      });
    }
    req.pipe(upstream);
  }

}

export async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error('Request JSON body too large');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}
