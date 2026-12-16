import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import { URL } from 'url';
import { logger } from '../logger';
import type { EnclaveTestcontainersConfig } from '../types/enclave-options';
import type { TestcontainersPortProxyLike } from './testcontainers-port-proxy';

export const TESTCONTAINERS_RUN_LABEL = 'awf.enclave.run';
export const TESTCONTAINERS_ENCLAVE_LABEL = 'awf.enclave';

const SAFE_DEFAULT_CAPS = [
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'SETGID',
  'SETUID',
  'NET_BIND_SERVICE',
];

const DOCKER_HUB_ALIASES = new Set([
  'docker.io',
  'index.docker.io',
  'registry-1.docker.io',
  'registry.hub.docker.com',
]);

const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;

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

/** Parse Docker memory string (e.g. "2g", "512m") to bytes. */
export function parseDockerSizeBytes(spec: string): number {
  const match = /^([1-9][0-9]{0,8})([bkmg])$/i.exec(spec.trim());
  if (!match) return 0;
  const value = Number.parseInt(match[1], 10);
  const unit = match[2].toLowerCase();
  const multipliers: Record<string, number> = {
    b: 1,
    k: 1024,
    m: 1024 ** 2,
    g: 1024 ** 3,
  };
  return value * (multipliers[unit] ?? 1);
}

/** Parse Docker image reference into normalized registry and repository/tag. */
export function parseImageReference(rawRef: string): { registry: string; repo: string; full: string } {
  const trimmed = rawRef.trim();
  const withoutDigest = trimmed.split('@')[0];
  const firstSlash = withoutDigest.indexOf('/');
  let registry = 'docker.io';
  let remainder = trimmed;

  if (firstSlash !== -1) {
    const candidate = withoutDigest.slice(0, firstSlash);
    if (candidate.includes('.') || candidate.includes(':') || candidate === 'localhost') {
      registry = candidate.toLowerCase();
      remainder = trimmed.slice(firstSlash + 1);
    }
  }
  if (DOCKER_HUB_ALIASES.has(registry)) {
    registry = 'docker.io';
  }
  const repoOnly = remainder.split('@')[0].split(':')[0];
  const normalizedRepo = registry === 'docker.io' && !repoOnly.includes('/')
    ? `library/${repoOnly}`
    : repoOnly;
  return {
    registry,
    repo: normalizedRepo,
    full: `${registry}/${registry === 'docker.io' && !remainder.includes('/') ? `library/${remainder}` : remainder}`,
  };
}

function matchSimplePattern(pattern: string, value: string): boolean {
  if (pattern === '*') return true;
  const [prefix, ...parts] = pattern.split('*');
  const suffix = parts.pop();
  if (suffix === undefined) return pattern === value;
  if (!value.startsWith(prefix) || !value.endsWith(suffix) || /[\r\n\u2028\u2029]/.test(value)) {
    return false;
  }
  let offset = prefix.length;
  for (const part of parts) {
    const index = value.indexOf(part, offset);
    if (index === -1) return false;
    offset = index + part.length;
  }
  return offset <= value.length - suffix.length;
}

export function isRyukImage(imageRef: string): boolean {
  const { repo } = parseImageReference(imageRef);
  return repo === 'testcontainers/ryuk' || repo === 'moby/ryuk';
}

export function isImageAllowed(
  rawRef: string,
  config: EnclaveTestcontainersConfig,
  defaultAllowedRegistries: string[],
): { allowed: boolean; reason?: string } {
  if (!rawRef || typeof rawRef !== 'string') {
    return { allowed: false, reason: 'missing image reference' };
  }
  const parsed = parseImageReference(rawRef);

  if (config.allowedImages && config.allowedImages.length > 0) {
    const matched = config.allowedImages.some((pattern) => {
      const normalizedPattern = parseImageReference(pattern).full;
      return matchSimplePattern(pattern, rawRef)
        || matchSimplePattern(normalizedPattern, parsed.full);
    });
    if (!matched) {
      return {
        allowed: false,
        reason: `image "${rawRef}" is not in enclaves[].testcontainers.allowed_images`,
      };
    }
    return { allowed: true };
  }

  const registries = (config.allowedRegistries ?? defaultAllowedRegistries).map((r) => {
    const lower = r.toLowerCase().trim();
    return DOCKER_HUB_ALIASES.has(lower) ? 'docker.io' : lower;
  });

  if (registries.length === 0) {
    return {
      allowed: false,
      reason: `registry "${parsed.registry}" is not allowed (no registries in allowed_registries or network.allowed)`,
    };
  }
  const registryAllowed = registries.some((reg) =>
    reg === parsed.registry || (reg.startsWith('.') && parsed.registry.endsWith(reg)),
  );
  if (!registryAllowed) {
    return {
      allowed: false,
      reason: `registry "${parsed.registry}" for image "${rawRef}" is not in allowed_registries`,
    };
  }
  return { allowed: true };
}

function isSensitiveWorkspacePath(resolvedPath: string, workspaceRoot: string): boolean {
  const rel = path.relative(workspaceRoot, resolvedPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return true;
  if (rel === '.git/config' || rel.startsWith('.git/hooks')) return true;
  return false;
}

/**
 * Host-side filtered Docker Engine API broker for on-demand Testcontainers.
 * Enforces run-ID tenant isolation, registry/image allowlists, hardened HostConfig,
 * internal-only networking, scoped Ryuk socket rewriting, and port-proxy mapping.
 */
export class TestcontainersBroker {
  private server?: http.Server;
  private readonly liveContainers = new Map<string, { memoryBytes: number; exposedPorts: string[] }>();
  private readonly ownedNetworks = new Set<string>();
  private readonly ownedVolumes = new Set<string>();
  private readonly ownedExecs = new Map<string, string>();
  private totalCreated = 0;

  constructor(private readonly opts: TestcontainersBrokerOptions) {}

  async start(): Promise<void> {
    fs.mkdirSync(path.dirname(this.opts.socketPath), { recursive: true, mode: 0o700 });
    try {
      fs.unlinkSync(this.opts.socketPath);
    } catch {
      // ignore ENOENT
    }

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.debug(`Testcontainers broker request error: ${message}`);
        if (!res.headersSent) {
          this.sendJson(res, 500, { message: `AWF testcontainers broker error: ${message}` });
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

  private recordReceipt(action: string, detail: Record<string, unknown>): void {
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

  private sendJson(res: http.ServerResponse, status: number, body: unknown): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(payload),
    });
    res.end(payload);
  }

  private deny(res: http.ServerResponse, reason: string, status = 403): void {
    this.recordReceipt('denied', { status, reason });
    this.sendJson(res, status, { message: `AWF testcontainers broker denied: ${reason}` });
  }

  private upstreamRequestOptions(
    method: string,
    targetPath: string,
    headers: http.IncomingHttpHeaders,
  ): http.RequestOptions {
    const cleanedHeaders: http.OutgoingHttpHeaders = { ...headers };
    delete cleanedHeaders.host;
    delete cleanedHeaders['content-length'];
    if (this.opts.upstreamEndpoint.startsWith('unix://')) {
      return {
        socketPath: this.opts.upstreamEndpoint.slice('unix://'.length),
        method,
        path: targetPath,
        headers: cleanedHeaders,
      };
    }
    const parsed = new URL(this.opts.upstreamEndpoint);
    return {
      hostname: parsed.hostname,
      port: Number(parsed.port || 2375),
      method,
      path: targetPath,
      headers: cleanedHeaders,
    };
  }

  private async callUpstreamJson(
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

  private pipeUpstream(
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
        this.sendJson(res, 502, { message: `AWF testcontainers broker upstream error: ${err.message}` });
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

  private async readJsonBody(req: http.IncomingMessage): Promise<any> {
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

  private async assertContainerOwned(idOrName: string): Promise<{ owned: boolean; inspect?: any }> {
    const res = await this.callUpstreamJson('GET', `/containers/${encodeURIComponent(idOrName)}/json`);
    if (res.status !== 200 || !res.data || typeof res.data !== 'object') {
      return { owned: false };
    }
    const labels = res.data.Config?.Labels ?? {};
    if (labels[TESTCONTAINERS_RUN_LABEL] !== this.opts.runId) {
      return { owned: false };
    }
    return { owned: true, inspect: res.data };
  }

  private async inspectVisibleImage(name: string, targetPath: string, res: http.ServerResponse) {
    const up = await this.callUpstreamJson('GET', targetPath);
    if (up.status !== 200) {
      res.writeHead(up.status, up.headers);
      res.end(up.raw);
      return;
    }
    const owner = up.data?.Config?.Labels?.[TESTCONTAINERS_RUN_LABEL];
    if (!up.data?.Config || typeof up.data.Id !== 'string'
      || (owner !== undefined && owner !== this.opts.runId)) {
      this.sendJson(res, 404, { message: `No such image: ${name}` });
      return;
    }
    return up;
  }

  private injectRunLabelFilter(url: URL): string {
    let filters: Record<string, unknown> = {};
    const existing = url.searchParams.get('filters');
    if (existing) {
      try {
        const parsed = JSON.parse(existing);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          filters = parsed as Record<string, unknown>;
        }
      } catch {
        filters = {};
      }
    }
    const runLabel = `${TESTCONTAINERS_RUN_LABEL}=${this.opts.runId}`;
    // Docker Engine accepts either map[string][]string or map[string]map[string]bool,
    // but rejects mixed formats in the same filters object.
    const usesMapFormat = Object.values(filters).some(
      (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
    );
    if (usesMapFormat) {
      const normalized: Record<string, Record<string, boolean>> = {};
      for (const [k, v] of Object.entries(filters)) {
        if (Array.isArray(v)) {
          const map: Record<string, boolean> = {};
          for (const item of v) map[String(item)] = true;
          normalized[k] = map;
        } else if (v && typeof v === 'object') {
          normalized[k] = { ...(v as Record<string, boolean>) };
        }
      }
      normalized.label = { ...(normalized.label ?? {}), [runLabel]: true };
      url.searchParams.set('filters', JSON.stringify(normalized));
    } else {
      const labels = Array.isArray(filters.label) ? [...(filters.label as string[])] : [];
      labels.push(runLabel);
      filters.label = labels;
      url.searchParams.set('filters', JSON.stringify(filters));
    }
    return `${url.pathname}${url.search}`;
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const rawUrl = req.url || '/';
    const parsedUrl = new URL(rawUrl, 'http://localhost');
    const apiPath = parsedUrl.pathname.replace(/^\/v\d+\.\d+(?=\/)/, '');

    // 1. Health / version / sanitized info
    if ((method === 'GET' || method === 'HEAD') && apiPath === '/_ping') {
      this.pipeUpstream(req, res, rawUrl);
      return;
    }
    if (method === 'GET' && apiPath === '/version') {
      this.pipeUpstream(req, res, rawUrl);
      return;
    }
    if (method === 'GET' && apiPath === '/info') {
      const up = await this.callUpstreamJson('GET', rawUrl);
      if (up.status !== 200 || typeof up.data !== 'object') {
        this.sendJson(res, up.status, up.data);
        return;
      }
      this.sendJson(res, 200, {
        ID: up.data.ID,
        ServerVersion: up.data.ServerVersion,
        OSType: up.data.OSType,
        Architecture: up.data.Architecture,
        NCPU: up.data.NCPU,
        MemTotal: up.data.MemTotal,
      });
      return;
    }

    if (apiPath === '/build' || apiPath === '/session' || apiPath === '/grpc') {
      this.deny(res, 'image builds and BuildKit sessions require an isolated per-run builder');
      return;
    }

    // 2. Images: pull & inspect
    if (method === 'POST' && apiPath === '/images/create') {
      const fromImage = parsedUrl.searchParams.get('fromImage') ?? '';
      const tag = parsedUrl.searchParams.get('tag') ?? '';
      const ref = tag && !fromImage.includes(':') && !fromImage.includes('@')
        ? `${fromImage}:${tag}`
        : fromImage;
      const verdict = isImageAllowed(ref, this.opts.config, this.opts.defaultAllowedRegistries);
      if (!verdict.allowed) {
        this.deny(res, verdict.reason!);
        return;
      }
      this.recordReceipt('image_pull', { image: ref });
      this.pipeUpstream(req, res, rawUrl, this.opts.config.pullTimeout * 1000);
      return;
    }
    if (method === 'GET' && apiPath === '/images/json') {
      const up = await this.callUpstreamJson('GET', rawUrl);
      if (up.status !== 200 || !Array.isArray(up.data)) {
        this.sendJson(res, up.status, up.data);
        return;
      }
      const filtered = up.data.filter((img: any) =>
        img.Labels?.[TESTCONTAINERS_RUN_LABEL] === undefined
        && Array.isArray(img.RepoTags) && img.RepoTags.some((t: string) =>
          isImageAllowed(t, this.opts.config, this.opts.defaultAllowedRegistries).allowed,
        ),
      );
      this.sendJson(res, 200, filtered);
      return;
    }
    const imageInspect = /^\/images\/(.+)\/json$/.exec(apiPath);
    if (method === 'GET' && imageInspect) {
      const name = decodeURIComponent(imageInspect[1]);
      if (!name.startsWith('sha256:')) {
        const verdict = isImageAllowed(name, this.opts.config, this.opts.defaultAllowedRegistries);
        if (!verdict.allowed) {
          this.deny(res, verdict.reason!);
          return;
        }
      }
      const image = await this.inspectVisibleImage(name, rawUrl, res);
      if (image) {
        res.writeHead(image.status, image.headers);
        res.end(image.raw);
      }
      return;
    }

    // 3. Containers: list & create
    if (method === 'GET' && apiPath === '/containers/json') {
      const filteredPath = this.injectRunLabelFilter(new URL(rawUrl, 'http://localhost'));
      this.pipeUpstream(req, res, filteredPath);
      return;
    }
    if (method === 'POST' && apiPath === '/containers/create') {
      await this.handleContainerCreate(req, res, rawUrl);
      return;
    }

    // 4. Container-scoped operations
    const containerMatch = /^\/containers\/([^/]+)\/(json|start|stop|kill|wait|logs|attach|archive|exec)$/.exec(apiPath);
    if (containerMatch) {
      const id = decodeURIComponent(containerMatch[1]);
      const op = containerMatch[2];
      const ownership = await this.assertContainerOwned(id);
      if (!ownership.owned) {
        this.sendJson(res, 404, { message: `No such container: ${id}` });
        return;
      }
      const fullId: string = ownership.inspect.Id;

      if (method === 'GET' && op === 'json') {
        const inspected = ownership.inspect;
        inspected.NetworkSettings = inspected.NetworkSettings ?? {};
        inspected.NetworkSettings.Ports = this.opts.portProxy.getDockerPortMap(fullId);
        this.sendJson(res, 200, inspected);
        return;
      }
      if (method === 'POST' && op === 'start') {
        const startRes = await this.callUpstreamJson('POST', rawUrl);
        if (startRes.status >= 200 && startRes.status < 300) {
          const refreshed = await this.callUpstreamJson('GET', `/containers/${encodeURIComponent(fullId)}/json`);
          const ip = refreshed.data?.NetworkSettings?.Networks?.[this.opts.networkName]?.IPAddress;
          if (typeof ip === 'string' && ip.length > 0) {
            await this.opts.portProxy.setTarget(fullId, ip);
          }
          this.recordReceipt('container_start', { id: fullId, ip });
        }
        res.writeHead(startRes.status, startRes.headers);
        res.end(startRes.raw);
        return;
      }
      if (method === 'POST' && op === 'exec') {
        const body = await this.readJsonBody(req);
        if (body.Privileged === true) {
          this.deny(res, 'privileged exec is not permitted');
          return;
        }
        const execRes = await this.callUpstreamJson('POST', rawUrl, body);
        if (execRes.status === 201 && execRes.data?.Id) {
          this.ownedExecs.set(String(execRes.data.Id), fullId);
        }
        res.writeHead(execRes.status, execRes.headers);
        res.end(execRes.raw);
        return;
      }
      if (method === 'PUT' && op === 'archive') {
        this.pipeUpstream(req, res, rawUrl, 30_000, MAX_ARCHIVE_BYTES);
        return;
      }
      this.pipeUpstream(req, res, rawUrl);
      return;
    }

    const containerDelete = /^\/containers\/([^/]+)$/.exec(apiPath);
    if (method === 'DELETE' && containerDelete) {
      const id = decodeURIComponent(containerDelete[1]);
      const ownership = await this.assertContainerOwned(id);
      if (!ownership.owned) {
        this.sendJson(res, 404, { message: `No such container: ${id}` });
        return;
      }
      const fullId: string = ownership.inspect.Id;
      const delRes = await this.callUpstreamJson('DELETE', rawUrl);
      if (delRes.status >= 200 && delRes.status < 300) {
        this.liveContainers.delete(fullId);
        await this.opts.portProxy.releaseContainer(fullId);
        this.recordReceipt('container_delete', { id: fullId });
      }
      res.writeHead(delRes.status, delRes.headers);
      res.end(delRes.raw);
      return;
    }

    // 5. Exec start / inspect
    const execMatch = /^\/exec\/([^/]+)\/(start|json)$/.exec(apiPath);
    if (execMatch) {
      const execId = decodeURIComponent(execMatch[1]);
      if (!this.ownedExecs.has(execId)) {
        this.sendJson(res, 404, { message: `No such exec instance: ${execId}` });
        return;
      }
      this.pipeUpstream(req, res, rawUrl);
      return;
    }

    // 6. Networks (forced internal + run-scoped)
    if (method === 'GET' && apiPath === '/networks') {
      const filteredPath = this.injectRunLabelFilter(new URL(rawUrl, 'http://localhost'));
      this.pipeUpstream(req, res, filteredPath);
      return;
    }
    if (method === 'POST' && apiPath === '/networks/create') {
      const body = await this.readJsonBody(req);
      body.Internal = true;
      body.Labels = {
        ...(body.Labels ?? {}),
        [TESTCONTAINERS_RUN_LABEL]: this.opts.runId,
        [TESTCONTAINERS_ENCLAVE_LABEL]: 'testcontainers',
      };
      const up = await this.callUpstreamJson('POST', rawUrl, body);
      if (up.status === 201 && up.data?.Id) {
        this.ownedNetworks.add(String(up.data.Id));
        if (typeof body.Name === 'string') this.ownedNetworks.add(body.Name);
      }
      res.writeHead(up.status, up.headers);
      res.end(up.raw);
      return;
    }
    const netMatch = /^\/networks\/([^/]+)(?:\/(connect|disconnect))?$/.exec(apiPath);
    if (netMatch) {
      const netId = decodeURIComponent(netMatch[1]);
      const upInspect = await this.callUpstreamJson('GET', `/networks/${encodeURIComponent(netId)}`);
      if (upInspect.status !== 200 || upInspect.data?.Labels?.[TESTCONTAINERS_RUN_LABEL] !== this.opts.runId) {
        this.sendJson(res, 404, { message: `No such network: ${netId}` });
        return;
      }
      if (method === 'GET' && !netMatch[2]) {
        this.sendJson(res, 200, upInspect.data);
        return;
      }
      this.pipeUpstream(req, res, rawUrl);
      return;
    }

    // 7. Volumes (local driver only + run-scoped)
    if (method === 'GET' && apiPath === '/volumes') {
      const filteredPath = this.injectRunLabelFilter(new URL(rawUrl, 'http://localhost'));
      this.pipeUpstream(req, res, filteredPath);
      return;
    }
    if (method === 'POST' && apiPath === '/volumes/create') {
      const body = await this.readJsonBody(req);
      if (body.Driver && body.Driver !== 'local') {
        this.deny(res, `volume driver "${body.Driver}" is not permitted`);
        return;
      }
      if (body.DriverOpts && Object.keys(body.DriverOpts).length > 0) {
        this.deny(res, 'custom volume DriverOpts are not permitted');
        return;
      }
      body.Driver = 'local';
      body.Labels = {
        ...(body.Labels ?? {}),
        [TESTCONTAINERS_RUN_LABEL]: this.opts.runId,
        [TESTCONTAINERS_ENCLAVE_LABEL]: 'testcontainers',
      };
      const up = await this.callUpstreamJson('POST', rawUrl, body);
      if (up.status === 201 && up.data?.Name) {
        this.ownedVolumes.add(String(up.data.Name));
      }
      res.writeHead(up.status, up.headers);
      res.end(up.raw);
      return;
    }
    const volMatch = /^\/volumes\/([^/]+)$/.exec(apiPath);
    if (volMatch) {
      const volName = decodeURIComponent(volMatch[1]);
      const upInspect = await this.callUpstreamJson('GET', `/volumes/${encodeURIComponent(volName)}`);
      if (upInspect.status !== 200 || upInspect.data?.Labels?.[TESTCONTAINERS_RUN_LABEL] !== this.opts.runId) {
        this.sendJson(res, 404, { message: `No such volume: ${volName}` });
        return;
      }
      this.pipeUpstream(req, res, rawUrl);
      return;
    }

    // 8. Events (run-scoped)
    if (method === 'GET' && apiPath === '/events') {
      const filteredPath = this.injectRunLabelFilter(new URL(rawUrl, 'http://localhost'));
      this.pipeUpstream(req, res, filteredPath);
      return;
    }

    this.deny(res, `endpoint ${method} ${apiPath} is not permitted`);
  }

  private async handleContainerCreate(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawUrl: string,
  ): Promise<void> {
    const body = await this.readJsonBody(req);
    const image: string = body.Image ?? '';
    if (Object.keys(body).some((key) => key !== 'Image' && key.toLowerCase() === 'image')) {
      this.deny(res, 'ambiguous image field');
      return;
    }
    const verdict = isImageAllowed(image, this.opts.config, this.opts.defaultAllowedRegistries);
    if (!verdict.allowed) {
      this.deny(res, verdict.reason!);
      return;
    }

    if (this.liveContainers.size >= this.opts.config.maxContainers) {
      this.deny(res, `concurrent container limit (${this.opts.config.maxContainers}) reached`, 429);
      return;
    }
    if (this.totalCreated >= this.opts.config.maxTotalContainers) {
      this.deny(res, `total container limit (${this.opts.config.maxTotalContainers}) reached`, 429);
      return;
    }

    const hostConfig = (body.HostConfig ??= {});
    if (hostConfig.Privileged === true) {
      this.deny(res, 'privileged containers are not permitted');
      return;
    }
    for (const field of ['PidMode', 'IpcMode', 'UsernsMode', 'CgroupnsMode'] as const) {
      if (hostConfig[field]) {
        this.deny(res, `HostConfig.${field} is not permitted`);
        return;
      }
    }
    if (Array.isArray(hostConfig.Devices) && hostConfig.Devices.length > 0) {
      this.deny(res, 'HostConfig.Devices is not permitted');
      return;
    }
    if (Array.isArray(hostConfig.DeviceRequests) && hostConfig.DeviceRequests.length > 0) {
      this.deny(res, 'HostConfig.DeviceRequests is not permitted');
      return;
    }
    if (Array.isArray(hostConfig.CapAdd) && hostConfig.CapAdd.length > 0) {
      this.deny(res, 'HostConfig.CapAdd is not permitted');
      return;
    }
    if (Array.isArray(hostConfig.SecurityOpt) && hostConfig.SecurityOpt.length > 0) {
      this.deny(res, 'HostConfig.SecurityOpt overrides are not permitted');
      return;
    }

    const netMode = String(hostConfig.NetworkMode || '');
    if (netMode === 'host' || netMode.startsWith('container:')) {
      this.deny(res, `NetworkMode "${netMode}" is not permitted`);
      return;
    }
    if (netMode && netMode !== 'bridge' && netMode !== 'default' && netMode !== 'none'
      && netMode !== this.opts.networkName && !this.ownedNetworks.has(netMode)) {
      this.deny(res, `NetworkMode "${netMode}" is not a run-owned network`);
      return;
    }

    // Validate & rewrite Binds / Mounts
    const ryuk = isRyukImage(image);
    const bindError = this.validateAndRewriteMounts(hostConfig, ryuk);
    if (bindError) {
      this.deny(res, bindError);
      return;
    }

    // Pin the checked image so a concurrent retag cannot change the run label.
    const createUrl = new URL(rawUrl, 'http://localhost');
    const platform = createUrl.searchParams.get('platform');
    const parts = platform ? platform.split('/') : [];
    if (parts.length > 3 || parts.some((part) => !part)) {
      this.sendJson(res, 400, { message: 'Invalid image platform' });
      return;
    }
    const version = /^\/v\d+\.\d+(?=\/)/.exec(createUrl.pathname)?.[0] ?? '';
    const inspectUrl = new URL(`${version}/images/${encodeURIComponent(image)}/json`, 'http://localhost');
    if (parts.length) {
      const [os, architecture, variant] = parts;
      inspectUrl.searchParams.set('platform', JSON.stringify({ os, architecture, variant }));
    }
    const inspected = await this.inspectVisibleImage(image, `${inspectUrl.pathname}${inspectUrl.search}`, res);
    if (!inspected) return;
    const checkedImage = inspected.data;
    if (!/^sha256:[a-f0-9]{64}$/.test(checkedImage.Id)
      || (parts.length > 0 && checkedImage.Os !== parts[0])
      || (parts.length > 1 && checkedImage.Architecture !== parts[1])
      || (parts.length > 2 && checkedImage.Variant !== parts[2])) {
      this.sendJson(res, 404, { message: `No such image: ${image}` });
      return;
    }
    body.Image = checkedImage.Id;

    // Enforce memory cap & aggregate memory budget
    const maxMem = parseDockerSizeBytes(this.opts.config.memoryLimit);
    const totalMemBudget = parseDockerSizeBytes(this.opts.config.totalMemoryLimit);
    const requestedMem = typeof hostConfig.Memory === 'number' && hostConfig.Memory > 0
      ? Math.min(hostConfig.Memory, maxMem)
      : maxMem;
    const currentMem = [...this.liveContainers.values()].reduce((acc, c) => acc + c.memoryBytes, 0);
    if (totalMemBudget > 0 && currentMem + requestedMem > totalMemBudget) {
      this.deny(res, `aggregate memory limit (${this.opts.config.totalMemoryLimit}) exceeded`, 429);
      return;
    }

    // Collect exposed ports before stripping host PortBindings
    const exposedPortKeys = new Set<string>([
      ...Object.keys(body.ExposedPorts ?? {}),
      ...Object.keys(hostConfig.PortBindings ?? {}),
    ]);

    // Harden container configuration
    body.Labels = {
      ...(body.Labels ?? {}),
      [TESTCONTAINERS_RUN_LABEL]: this.opts.runId,
      [TESTCONTAINERS_ENCLAVE_LABEL]: 'testcontainers',
    };
    const effectiveNetwork = netMode === 'none'
      ? 'none'
      : (this.ownedNetworks.has(netMode) ? netMode : this.opts.networkName);
    hostConfig.NetworkMode = effectiveNetwork;
    if (effectiveNetwork === 'none') {
      delete body.NetworkingConfig;
    } else if (body.NetworkingConfig?.EndpointsConfig && typeof body.NetworkingConfig.EndpointsConfig === 'object') {
      const cleanedEndpoints: Record<string, unknown> = {};
      for (const [epName, epCfg] of Object.entries(body.NetworkingConfig.EndpointsConfig)) {
        if (epName === effectiveNetwork || this.ownedNetworks.has(epName)) {
          cleanedEndpoints[epName] = epCfg;
        }
      }
      if (!cleanedEndpoints[effectiveNetwork]) {
        cleanedEndpoints[effectiveNetwork] = {};
      }
      body.NetworkingConfig = { EndpointsConfig: cleanedEndpoints };
    }
    hostConfig.PortBindings = {};
    hostConfig.PublishAllPorts = false;
    hostConfig.Memory = requestedMem;
    hostConfig.NanoCpus = Math.round(Number.parseFloat(this.opts.config.cpuLimit) * 1e9);
    hostConfig.PidsLimit = this.opts.config.pidsLimit;
    hostConfig.CapDrop = ['ALL'];
    hostConfig.CapAdd = [...SAFE_DEFAULT_CAPS];
    hostConfig.SecurityOpt = ['no-new-privileges:true'];

    const up = await this.callUpstreamJson('POST', rawUrl, body);
    if (up.status === 201 && up.data?.Id) {
      const containerId = String(up.data.Id);
      const portKeys = [...exposedPortKeys];
      try {
        await this.opts.portProxy.allocate(containerId, portKeys);
      } catch (err) {
        await this.callUpstreamJson('DELETE', `/containers/${encodeURIComponent(containerId)}?force=1`);
        this.deny(res, err instanceof Error ? err.message : 'port allocation failed', 429);
        return;
      }
      this.liveContainers.set(containerId, { memoryBytes: requestedMem, exposedPorts: portKeys });
      this.totalCreated++;
      this.recordReceipt('container_create', { id: containerId, image, ports: portKeys });
    }
    res.writeHead(up.status, up.headers);
    res.end(up.raw);
  }

  private validateAndRewriteMounts(hostConfig: any, ryuk: boolean): string | undefined {
    const workspaceRoot = fs.existsSync(this.opts.workspaceDir)
      ? fs.realpathSync(this.opts.workspaceDir)
      : path.resolve(this.opts.workspaceDir);

    const validateBindSource = (source: string, target: string): { ok: boolean; rewritten?: string; readOnly?: boolean; error?: string } => {
      if (ryuk && this.opts.config.ryuk === 'scoped-broker' && target === '/var/run/docker.sock') {
        return { ok: true, rewritten: this.opts.socketPath, readOnly: false };
      }
      if (source === '/var/run/docker.sock' || target === '/var/run/docker.sock') {
        return { ok: false, error: 'mounting /var/run/docker.sock is not permitted' };
      }
      if (this.opts.config.workspaceMounts === 'none') {
        return { ok: false, error: `bind mount "${source}" is not permitted (workspace_mounts=none)` };
      }
      let resolved: string;
      try {
        resolved = fs.existsSync(source) ? fs.realpathSync(source) : path.resolve(source);
      } catch {
        return { ok: false, error: `bind mount "${source}" could not be resolved` };
      }
      if (isSensitiveWorkspacePath(resolved, workspaceRoot)) {
        return { ok: false, error: `bind mount "${source}" is outside workspace or targets sensitive .git files` };
      }
      return {
        ok: true,
        rewritten: resolved,
        readOnly: this.opts.config.workspaceMounts === 'readonly',
      };
    };

    if (Array.isArray(hostConfig.Binds)) {
      const rewrittenBinds: string[] = [];
      for (const bind of hostConfig.Binds) {
        if (typeof bind !== 'string') return 'invalid HostConfig.Binds entry';
        const parts = bind.split(':');
        if (parts.length < 2) return `invalid bind spec "${bind}"`;
        const [source, target, mode] = parts;
        // Allow named volumes owned by this run
        if (!source.startsWith('/') && this.ownedVolumes.has(source)) {
          rewrittenBinds.push(bind);
          continue;
        }
        const check = validateBindSource(source, target);
        if (!check.ok) return check.error;
        const effectiveMode = check.readOnly ? 'ro' : (mode || 'rw');
        rewrittenBinds.push(`${check.rewritten}:${target}:${effectiveMode}`);
      }
      hostConfig.Binds = rewrittenBinds;
    }

    if (Array.isArray(hostConfig.Mounts)) {
      for (const mount of hostConfig.Mounts) {
        const type = String(mount?.Type || '').toLowerCase();
        if (type === 'tmpfs') continue;
        if (type === 'volume') {
          if (mount.Source && !this.ownedVolumes.has(mount.Source)) {
            return `volume "${mount.Source}" is not owned by this run`;
          }
          continue;
        }
        if (type === 'bind') {
          const check = validateBindSource(String(mount.Source || ''), String(mount.Target || ''));
          if (!check.ok) return check.error;
          mount.Source = check.rewritten;
          if (check.readOnly) mount.ReadOnly = true;
          continue;
        }
        return `mount type "${type}" is not permitted`;
      }
    }

    return undefined;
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
      const ownership = await this.assertContainerOwned(decodeURIComponent(attachMatch[1]));
      if (!ownership.owned) {
        clientSocket.end('HTTP/1.1 404 Not Found\r\n\r\n');
        return;
      }
    } else if (execStartMatch) {
      if (!this.ownedExecs.has(decodeURIComponent(execStartMatch[1]))) {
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
