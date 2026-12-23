import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { URL } from 'url';
import { logger } from '../logger';
import type { EnclaveTestcontainersConfig } from '../types/enclave-options';
import type { TestcontainersPortProxyLike } from './testcontainers-port-proxy';
import { TESTCONTAINERS_RUN_LABEL } from './testcontainers-broker-policy';
import { handleRequest } from './testcontainers-broker-routes';
import { DockerUpstream, sendJson } from './testcontainers-broker-upstream';

export {
  isImageAllowed, isRyukImage, parseDockerSizeBytes, parseImageReference,
  TESTCONTAINERS_ENCLAVE_LABEL, TESTCONTAINERS_RUN_LABEL,
} from './testcontainers-broker-policy';

export interface TestcontainersBrokerOptions {
  runId: string;
  config: EnclaveTestcontainersConfig;
  /** Upstream Docker daemon endpoint (unix:///var/run/docker.sock or tcp://127.0.0.1:...). */
  upstreamEndpoint: string;
  /** Path where this broker listens (also used when rewriting Ryuk's docker.sock bind). */
  socketPath: string;
  /** Internal Docker network name for this run (awf-tc-<id>). */
  networkName: string;
  /** Host workspace path permitted for workspace_mounts policy. */
  workspaceDir: string;
  /** Default allowed registries derived from AWF network.allowed when allowedRegistries is omitted. */
  defaultAllowedRegistries: string[];
  /** Port proxy bound on the awf-tc bridge gateway IP. */
  portProxy: TestcontainersPortProxyLike;
  /** Optional path to append JSONL receipts. */
  receiptsPath?: string;
}

class BrokerContext {
  readonly liveContainers = new Map<string, { memoryBytes: number; exposedPorts: string[]; networkName: string }>();
  readonly ownedNetworks = new Set<string>();
  readonly ownedNetworkNames = new Map<string, string>();
  readonly ownedVolumes = new Set<string>();
  readonly ownedExecs = new Map<string, string>();
  totalCreated = 0;

  readonly upstream: DockerUpstream;

  constructor(readonly opts: TestcontainersBrokerOptions) {
    this.upstream = new DockerUpstream(opts.upstreamEndpoint, this.recordReceipt.bind(this));
  }

  recordReceipt(action: string, detail: Record<string, unknown>): void {
    if (!this.opts.config.receipts || !this.opts.receiptsPath) return;
    try {
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        runId: this.opts.runId,
        action,
        ...detail,
      });
      fs.appendFileSync(this.opts.receiptsPath, `${line}\n`, { mode: 0o600 });
    } catch {
      // best-effort audit trail
    }
  }

  async assertContainerOwned(idOrName: string): Promise<{ owned: boolean; inspect?: any }> {
    const res = await this.upstream.callUpstreamJson('GET', `/containers/${encodeURIComponent(idOrName)}/json`);
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
      return { owned: false };
    }
    const labels = res.data.Config?.Labels ?? {};
    if (labels[TESTCONTAINERS_RUN_LABEL] !== this.opts.runId) {
      return { owned: false };
    }
    return { owned: true, inspect: res.data };
  }

  async inspectVisibleImage(name: string, targetPath: string, res: http.ServerResponse) {
    const up = await this.upstream.callUpstreamJson('GET', targetPath);
    if (up.status !== 200) {
      res.writeHead(up.status, up.headers);
      res.end(up.raw);
      return;
    }
    const owner = up.data?.Config?.Labels?.[TESTCONTAINERS_RUN_LABEL];
    if (!up.data?.Config || typeof up.data.Id !== 'string'
      || (owner !== undefined && owner !== this.opts.runId)) {
      sendJson(res, 404, { message: `No such image: ${name}` });
      return;
    }
    return up;
  }
}

export type { BrokerContext };

/**
 * Host-side filtered Docker Engine API broker for on-demand Testcontainers.
 * Enforces run-ID tenant isolation, registry/image allowlists, hardened HostConfig,
 * internal-only networking, scoped Ryuk socket rewriting, and port-proxy mapping.
 */
export class TestcontainersBroker {
  private server?: http.Server;
  private readonly ctx: BrokerContext;

  constructor(private readonly opts: TestcontainersBrokerOptions) {
    this.ctx = new BrokerContext(opts);
  }

  async start(): Promise<void> {
    fs.mkdirSync(path.dirname(this.opts.socketPath), { recursive: true, mode: 0o700 });
    try {
      fs.unlinkSync(this.opts.socketPath);
    } catch {
      // ignore ENOENT
    }

    this.server = http.createServer((req, res) => {
      void handleRequest(this.ctx, req, res).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.debug(`Testcontainers broker request error: ${message}`);
        if (!res.headersSent) {
          sendJson(res, 500, { message: `AWF testcontainers broker error: ${message}` });
        } else {
          res.end();
        }
      });
    });

    this.server.on('upgrade', (req, socket, head) => {
      void this.handleUpgrade(req, socket as net.Socket, head).catch((err: unknown) => {
        logger.debug(`Testcontainers broker upgrade error: ${err instanceof Error ? err.message : String(err)}`);
        socket.destroy();
      });
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.opts.socketPath, () => {
        this.server!.removeListener('error', reject);
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.server) {
      const server = this.server;
      this.server = undefined;
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    try {
      fs.unlinkSync(this.opts.socketPath);
    } catch {
      // ignore
    }
  }

  private async handleUpgrade(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    const rawUrl = req.url || '/';
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    const apiPath = parsedUrl.pathname.replace(/^\/v\d+\.\d+(?=\/)/, '');

    const attachMatch = /^\/containers\/([^/]+)\/attach$/.exec(apiPath);
    const execStartMatch = /^\/exec\/([^/]+)\/start$/.exec(apiPath);
    if (attachMatch) {
      const ownership = await this.ctx.assertContainerOwned(decodeURIComponent(attachMatch[1]));
      if (!ownership.owned) {
        clientSocket.end('HTTP/1.1 404 Not Found\r\n\r\n');
        return;
      }
    } else if (execStartMatch) {
      if (!this.ctx.ownedExecs.has(decodeURIComponent(execStartMatch[1]))) {
        clientSocket.end('HTTP/1.1 404 Not Found\r\n\r\n');
        return;
      }
    } else {
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }

    const contentLength = Number(req.headers['content-length'] || 0);
    let bodyBuf: Buffer = Buffer.alloc(0);
    if (contentLength > 0 && head.length < contentLength) {
      // Node's http.Server parses Content-Length request bodies on POST + Upgrade
      // into `req` instead of passing them in `head` or leaving them on clientSocket.
      bodyBuf = await new Promise<Buffer>((resolve) => {
        const chunks: Buffer[] = [];
        let received = 0;
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          resolve(Buffer.concat(chunks));
        };
        req.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          received += chunk.length;
          if (received >= contentLength) finish();
        });
        req.on('end', finish);
        req.on('error', finish);
        req.resume();
      });
    }

    const upstream = this.opts.upstreamEndpoint.startsWith('unix://')
      ? net.connect({ path: this.opts.upstreamEndpoint.slice('unix://'.length) })
      : net.connect({
          host: new URL(this.opts.upstreamEndpoint).hostname,
          port: Number(new URL(this.opts.upstreamEndpoint).port || 2375),
        });

    upstream.on('connect', () => {
      const headerLines = [`${req.method || 'POST'} ${rawUrl} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        headerLines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${headerLines.join('\r\n')}\r\n\r\n`);
      if (bodyBuf.length > 0) upstream.write(bodyBuf);
      if (head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });

    const cleanup = () => {
      clientSocket.destroy();
      upstream.destroy();
    };
    upstream.on('error', cleanup);
    clientSocket.on('error', cleanup);
  }
}
