import * as http from 'http';
import { URL } from 'url';
import type { BrokerContext } from './testcontainers-broker';
import { handleContainerCreate } from './testcontainers-broker-create';
import { isImageAllowed, TESTCONTAINERS_ENCLAVE_LABEL, TESTCONTAINERS_RUN_LABEL } from './testcontainers-broker-policy';
import { readJsonBody, sendJson } from './testcontainers-broker-upstream';

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;

interface Route {
  ctx: BrokerContext;
  req: http.IncomingMessage;
  res: http.ServerResponse;
  method: string;
  rawUrl: string;
  parsedUrl: URL;
  apiPath: string;
}

function injectRunLabelFilter(url: URL, runId: string): string {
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
  const runLabel = `${TESTCONTAINERS_RUN_LABEL}=${runId}`;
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

export async function handleRequest(ctx: BrokerContext, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const method = (req.method || 'GET').toUpperCase();
  const rawUrl = req.url || '/';
  const parsedUrl = new URL(rawUrl, 'http://localhost');
  const apiPath = parsedUrl.pathname.replace(/^\/v\d+\.\d+(?=\/)/, '');

  if (method === 'GET' && ['/containers/json', '/networks', '/volumes', '/events'].includes(apiPath)) {
    ctx.upstream.pipeUpstream(req, res, injectRunLabelFilter(parsedUrl, ctx.opts.runId));
    return;
  }

  if (apiPath === '/build' || apiPath === '/session' || apiPath === '/grpc') {
    ctx.upstream.deny(res, 'image builds and BuildKit sessions require an isolated per-run builder');
    return;
  }

  const route = { ctx, req, res, method, rawUrl, parsedUrl, apiPath };
  switch (apiPath.split('/', 2)[1]) {
    case 'images': return handleImages(route);
    case 'containers': return handleContainers(route);
    case 'exec': return handleExec(route);
    case 'networks': return handleNetworks(route);
    case 'volumes': return handleVolumes(route);
    default: return handleSystem(route);
  }
}

function denyEndpoint({ ctx, res, method, apiPath }: Route): void {
  ctx.upstream.deny(res, `endpoint ${method} ${apiPath} is not permitted`);
}

async function handleSystem(route: Route): Promise<void> {
  const { ctx, req, res, method, apiPath, rawUrl } = route;
  if ((method === 'GET' || method === 'HEAD') && apiPath === '/_ping') {
    ctx.upstream.pipeUpstream(req, res, rawUrl);
    return;
  }
  if (method === 'GET' && apiPath === '/version') {
    ctx.upstream.pipeUpstream(req, res, rawUrl);
    return;
  }
  if (method === 'GET' && apiPath === '/info') {
    const up = await ctx.upstream.callUpstreamJson('GET', rawUrl);
    if (up.status !== 200 || typeof up.data !== 'object') {
      sendJson(res, up.status, up.data);
      return;
    }
    sendJson(res, 200, {
      ID: up.data.ID,
      ServerVersion: up.data.ServerVersion,
      OSType: up.data.OSType,
      Architecture: up.data.Architecture,
      NCPU: up.data.NCPU,
      MemTotal: up.data.MemTotal,
    });
    return;
  }

  denyEndpoint(route);
}

async function handleImages(route: Route): Promise<void> {
  const { ctx, req, res, method, apiPath, rawUrl, parsedUrl } = route;
  if (method === 'POST' && apiPath === '/images/create') {
    const fromImage = parsedUrl.searchParams.get('fromImage') ?? '';
    const tag = parsedUrl.searchParams.get('tag') ?? '';
    const ref = tag && !fromImage.includes(':') && !fromImage.includes('@')
      ? `${fromImage}:${tag}`
      : fromImage;
    const verdict = isImageAllowed(ref, ctx.opts.config, ctx.opts.defaultAllowedRegistries);
    if (!verdict.allowed) {
      ctx.upstream.deny(res, verdict.reason!);
      return;
    }
    ctx.recordReceipt('image_pull', { image: ref });
    ctx.upstream.pipeUpstream(req, res, rawUrl, ctx.opts.config.pullTimeout * 1000);
    return;
  }
  if (method === 'GET' && apiPath === '/images/json') {
    const up = await ctx.upstream.callUpstreamJson('GET', rawUrl);
    if (up.status !== 200 || !Array.isArray(up.data)) {
      sendJson(res, up.status, up.data);
      return;
    }
    const filtered = up.data.filter((img: any) =>
      img.Labels?.[TESTCONTAINERS_RUN_LABEL] === undefined
      && Array.isArray(img.RepoTags) && img.RepoTags.some((t: string) =>
        isImageAllowed(t, ctx.opts.config, ctx.opts.defaultAllowedRegistries).allowed,
      ),
    );
    sendJson(res, 200, filtered);
    return;
  }
  const imageInspect = /^\/images\/(.+)\/json$/.exec(apiPath);
  if (method === 'GET' && imageInspect) {
    const name = decodeURIComponent(imageInspect[1]);
    if (!name.startsWith('sha256:')) {
      const verdict = isImageAllowed(name, ctx.opts.config, ctx.opts.defaultAllowedRegistries);
      if (!verdict.allowed) {
        ctx.upstream.deny(res, verdict.reason!);
        return;
      }
    }
    const image = await ctx.inspectVisibleImage(name, rawUrl, res);
    if (image) {
      res.writeHead(image.status, image.headers);
      res.end(image.raw);
    }
    return;
  }

  denyEndpoint(route);
}

async function handleContainers(route: Route): Promise<void> {
  const { ctx, req, res, method, apiPath, rawUrl } = route;
  if (method === 'POST' && apiPath === '/containers/create') {
    return handleContainerCreate(ctx, req, res, rawUrl);
  }

  const match = /^\/containers\/([^/]+)(?:\/(json|start|stop|kill|wait|logs|attach|archive|exec))?$/.exec(apiPath);
  if (!match || (!match[2] && method !== 'DELETE')) {
    return denyEndpoint(route);
  }
  const id = decodeURIComponent(match[1]);
  const op = match[2];
  const ownership = await ctx.assertContainerOwned(id);
  if (!ownership.owned) {
    sendJson(res, 404, { message: `No such container: ${id}` });
    return;
  }
  const fullId: string = ownership.inspect.Id;

  if (op) {
    if (method === 'GET' && op === 'json') {
      const inspected = ownership.inspect;
      inspected.NetworkSettings = inspected.NetworkSettings ?? {};
      inspected.NetworkSettings.Ports = ctx.opts.portProxy.getDockerPortMap(fullId);
      sendJson(res, 200, inspected);
      return;
    }
    if (method === 'POST' && op === 'start') {
      const startRes = await ctx.upstream.callUpstreamJson('POST', rawUrl);
      if (startRes.status >= 200 && startRes.status < 300) {
        const refreshed = await ctx.upstream.callUpstreamJson('GET', `/containers/${encodeURIComponent(fullId)}/json`);
        const networkName = ctx.liveContainers.get(fullId)?.networkName ?? ctx.opts.networkName;
        const ip = refreshed.data?.NetworkSettings?.Networks?.[networkName]?.IPAddress;
        if (typeof ip === 'string' && ip.length > 0) {
          await ctx.opts.portProxy.setTarget(fullId, ip);
        }
        ctx.recordReceipt('container_start', { id: fullId, ip });
      }
      res.writeHead(startRes.status, startRes.headers);
      res.end(startRes.raw);
      return;
    }
    if (method === 'POST' && op === 'exec') {
      const body = await readJsonBody(req);
      if (body.Privileged === true) {
        ctx.upstream.deny(res, 'privileged exec is not permitted');
        return;
      }
      const execRes = await ctx.upstream.callUpstreamJson('POST', rawUrl, body);
      if (execRes.status === 201 && execRes.data?.Id) {
        ctx.ownedExecs.set(String(execRes.data.Id), fullId);
      }
      res.writeHead(execRes.status, execRes.headers);
      res.end(execRes.raw);
      return;
    }
    if (method === 'PUT' && op === 'archive') {
      ctx.upstream.pipeUpstream(req, res, rawUrl, 30_000, MAX_ARCHIVE_BYTES);
      return;
    }
    ctx.upstream.pipeUpstream(req, res, rawUrl);
    return;
  }

  const delRes = await ctx.upstream.callUpstreamJson('DELETE', rawUrl);
  if (delRes.status >= 200 && delRes.status < 300) {
    ctx.liveContainers.delete(fullId);
    await ctx.opts.portProxy.releaseContainer(fullId);
    ctx.recordReceipt('container_delete', { id: fullId });
  }
  res.writeHead(delRes.status, delRes.headers);
  res.end(delRes.raw);
}

function handleExec(route: Route): void {
  const { ctx, req, res, apiPath, rawUrl } = route;
  const execMatch = /^\/exec\/([^/]+)\/(start|json)$/.exec(apiPath);
  if (execMatch) {
    const execId = decodeURIComponent(execMatch[1]);
    if (!ctx.ownedExecs.has(execId)) {
      sendJson(res, 404, { message: `No such exec instance: ${execId}` });
      return;
    }
    ctx.upstream.pipeUpstream(req, res, rawUrl);
    return;
  }

  denyEndpoint(route);
}

async function handleNetworks(route: Route): Promise<void> {
  const { ctx, req, res, method, apiPath, rawUrl } = route;
  if (method === 'POST' && apiPath === '/networks/create') {
    const body = await readJsonBody(req);
    body.Internal = true;
    body.Labels = {
      ...(body.Labels ?? {}),
      [TESTCONTAINERS_RUN_LABEL]: ctx.opts.runId,
      [TESTCONTAINERS_ENCLAVE_LABEL]: 'testcontainers',
    };
    const up = await ctx.upstream.callUpstreamJson('POST', rawUrl, body);
    if (up.status === 201 && up.data?.Id) {
      const id = String(up.data.Id);
      const name = typeof body.Name === 'string' ? body.Name : id;
      ctx.ownedNetworks.add(id);
      ctx.ownedNetworks.add(name);
      ctx.ownedNetworkNames.set(id, name);
      ctx.ownedNetworkNames.set(name, name);
    }
    res.writeHead(up.status, up.headers);
    res.end(up.raw);
    return;
  }
  const netMatch = /^\/networks\/([^/]+)(?:\/(connect|disconnect))?$/.exec(apiPath);
  if (netMatch) {
    const netId = decodeURIComponent(netMatch[1]);
    const upInspect = await ctx.upstream.callUpstreamJson('GET', `/networks/${encodeURIComponent(netId)}`);
    if (upInspect.status !== 200 || upInspect.data?.Labels?.[TESTCONTAINERS_RUN_LABEL] !== ctx.opts.runId) {
      sendJson(res, 404, { message: `No such network: ${netId}` });
      return;
    }
    if (method === 'GET' && !netMatch[2]) {
      sendJson(res, 200, upInspect.data);
      return;
    }
    ctx.upstream.pipeUpstream(req, res, rawUrl);
    return;
  }

  denyEndpoint(route);
}

async function handleVolumes(route: Route): Promise<void> {
  const { ctx, req, res, method, apiPath, rawUrl } = route;
  if (method === 'POST' && apiPath === '/volumes/create') {
    const body = await readJsonBody(req);
    if (body.Driver && body.Driver !== 'local') {
      ctx.upstream.deny(res, `volume driver "${body.Driver}" is not permitted`);
      return;
    }
    if (body.DriverOpts && Object.keys(body.DriverOpts).length > 0) {
      ctx.upstream.deny(res, 'custom volume DriverOpts are not permitted');
      return;
    }
    body.Driver = 'local';
    body.Labels = {
      ...(body.Labels ?? {}),
      [TESTCONTAINERS_RUN_LABEL]: ctx.opts.runId,
      [TESTCONTAINERS_ENCLAVE_LABEL]: 'testcontainers',
    };
    const up = await ctx.upstream.callUpstreamJson('POST', rawUrl, body);
    if (up.status === 201 && up.data?.Name) {
      ctx.ownedVolumes.add(String(up.data.Name));
    }
    res.writeHead(up.status, up.headers);
    res.end(up.raw);
    return;
  }
  const volMatch = /^\/volumes\/([^/]+)$/.exec(apiPath);
  if (volMatch) {
    const volName = decodeURIComponent(volMatch[1]);
    const upInspect = await ctx.upstream.callUpstreamJson('GET', `/volumes/${encodeURIComponent(volName)}`);
    if (upInspect.status !== 200 || upInspect.data?.Labels?.[TESTCONTAINERS_RUN_LABEL] !== ctx.opts.runId) {
      sendJson(res, 404, { message: `No such volume: ${volName}` });
      return;
    }
    ctx.upstream.pipeUpstream(req, res, rawUrl);
    return;
  }

  denyEndpoint(route);
}
