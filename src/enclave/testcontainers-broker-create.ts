import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import type { BrokerContext } from './testcontainers-broker';
import { readJsonBody, sendJson } from './testcontainers-broker-upstream';
import {
  isImageAllowed, isRyukImage, isSensitiveWorkspacePath, parseDockerSizeBytes,
  TESTCONTAINERS_ENCLAVE_LABEL, TESTCONTAINERS_RUN_LABEL,
} from './testcontainers-broker-policy';

const SAFE_DEFAULT_CAPS = [
  'CHOWN',
  'DAC_OVERRIDE',
  'FOWNER',
  'SETGID',
  'SETUID',
  'NET_BIND_SERVICE',
];

export async function handleContainerCreate(
  ctx: BrokerContext,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  rawUrl: string,
): Promise<void> {
  const body = await readJsonBody(req);
  const image: string = body.Image ?? '';
  if (Object.keys(body).some((key) => key !== 'Image' && key.toLowerCase() === 'image')) {
    ctx.upstream.deny(res, 'ambiguous image field');
    return;
  }
  const verdict = isImageAllowed(image, ctx.opts.config, ctx.opts.defaultAllowedRegistries);
  if (!verdict.allowed) {
    ctx.upstream.deny(res, verdict.reason!);
    return;
  }

  if (ctx.liveContainers.size >= ctx.opts.config.maxContainers) {
    ctx.upstream.deny(res, `concurrent container limit (${ctx.opts.config.maxContainers}) reached`, 429);
    return;
  }
  if (ctx.totalCreated >= ctx.opts.config.maxTotalContainers) {
    ctx.upstream.deny(res, `total container limit (${ctx.opts.config.maxTotalContainers}) reached`, 429);
    return;
  }

  const hostConfig = (body.HostConfig ??= {});
  const error = validateHostConfig(hostConfig);
  if (error) {
    ctx.upstream.deny(res, error);
    return;
  }

  const netMode = String(hostConfig.NetworkMode || '');
  if (netMode === 'host' || netMode.startsWith('container:')) {
    ctx.upstream.deny(res, `NetworkMode "${netMode}" is not permitted`);
    return;
  }
  if (netMode && netMode !== 'bridge' && netMode !== 'default' && netMode !== 'none'
    && netMode !== ctx.opts.networkName && !ctx.ownedNetworks.has(netMode)) {
    ctx.upstream.deny(res, `NetworkMode "${netMode}" is not a run-owned network`);
    return;
  }

  const bindError = validateAndRewriteMounts(ctx, hostConfig, isRyukImage(image));
  if (bindError) {
    ctx.upstream.deny(res, bindError);
    return;
  }

  // Enforce memory cap & aggregate memory budget
  const maxMem = parseDockerSizeBytes(ctx.opts.config.memoryLimit);
  const totalMemBudget = parseDockerSizeBytes(ctx.opts.config.totalMemoryLimit);
  const requestedMem = typeof hostConfig.Memory === 'number' && hostConfig.Memory > 0
    ? Math.min(hostConfig.Memory, maxMem)
    : maxMem;
  const currentMem = [...ctx.liveContainers.values()].reduce((acc, c) => acc + c.memoryBytes, 0);
  if (totalMemBudget > 0 && currentMem + requestedMem > totalMemBudget) {
    ctx.upstream.deny(res, `aggregate memory limit (${ctx.opts.config.totalMemoryLimit}) exceeded`, 429);
    return;
  }

  // Pin the checked image so a concurrent retag cannot change the run label.
  const createUrl = new URL(rawUrl, 'http://localhost');
  const platform = createUrl.searchParams.get('platform');
  const parts = platform ? platform.split('/') : [];
  if (parts.length > 3 || parts.some((part) => !part)) {
    sendJson(res, 400, { message: 'Invalid image platform' });
    return;
  }
  const version = /^\/v\d+\.\d+(?=\/)/.exec(createUrl.pathname)?.[0] ?? '';
  const inspectUrl = new URL(`${version}/images/${encodeURIComponent(image)}/json`, 'http://localhost');
  if (parts.length) {
    const [os, architecture, variant] = parts;
    inspectUrl.searchParams.set('platform', JSON.stringify({ os, architecture, variant }));
  }
  const inspected = await ctx.inspectVisibleImage(image, `${inspectUrl.pathname}${inspectUrl.search}`, res);
  if (!inspected) return;
  const checkedImage = inspected.data;
  if (!/^sha256:[a-f0-9]{64}$/.test(checkedImage.Id)
    || (parts.length > 0 && checkedImage.Os !== parts[0])
    || (parts.length > 1 && checkedImage.Architecture !== parts[1])
    || (parts.length > 2 && checkedImage.Variant !== parts[2])) {
    sendJson(res, 404, { message: `No such image: ${image}` });
    return;
  }
  body.Image = checkedImage.Id;

  // Collect exposed ports before stripping host PortBindings
  const exposedPortKeys = new Set<string>([
    ...Object.keys(body.ExposedPorts ?? {}),
    ...Object.keys(hostConfig.PortBindings ?? {}),
  ]);
  const portKeys = [...exposedPortKeys];
  const hasTcpPort = portKeys.some((key) => !key.includes('/') || key.endsWith('/tcp'));
  const targetNetwork = hardenContainer(ctx, body, netMode, requestedMem);
  await createContainer(ctx, res, rawUrl, body, portKeys, hasTcpPort ? targetNetwork : undefined);
}

function validateHostConfig(hostConfig: Record<string, unknown>): string | undefined {
  if (hostConfig.Privileged === true) {
    return 'privileged containers are not permitted';
  }
  for (const field of ['PidMode', 'IpcMode', 'UsernsMode', 'CgroupnsMode'] as const) {
    if (hostConfig[field]) {
      return `HostConfig.${field} is not permitted`;
    }
  }
  if (Array.isArray(hostConfig.Devices) && hostConfig.Devices.length > 0) {
    return 'HostConfig.Devices is not permitted';
  }
  if (Array.isArray(hostConfig.DeviceRequests) && hostConfig.DeviceRequests.length > 0) {
    return 'HostConfig.DeviceRequests is not permitted';
  }
  if (Array.isArray(hostConfig.CapAdd) && hostConfig.CapAdd.length > 0) {
    return 'HostConfig.CapAdd is not permitted';
  }
  if (Array.isArray(hostConfig.SecurityOpt) && hostConfig.SecurityOpt.length > 0) {
    return 'HostConfig.SecurityOpt overrides are not permitted';
  }
  return undefined;
}

function hardenContainer(ctx: BrokerContext, body: any, netMode: string, requestedMem: number): string {
  const hostConfig = body.HostConfig;
  body.Labels = {
    ...(body.Labels ?? {}),
    [TESTCONTAINERS_RUN_LABEL]: ctx.opts.runId,
    [TESTCONTAINERS_ENCLAVE_LABEL]: 'testcontainers',
  };
  const effectiveNetwork = netMode === 'none'
    ? 'none'
    : (ctx.ownedNetworks.has(netMode) ? netMode : ctx.opts.networkName);
  hostConfig.NetworkMode = effectiveNetwork;
  const endpoints = body.NetworkingConfig?.EndpointsConfig;
  if (effectiveNetwork === 'none') {
    delete body.NetworkingConfig;
  } else if (endpoints && typeof endpoints === 'object') {
    const cleanedEndpoints: Record<string, unknown> = {};
    const selectedNetworkName = ctx.ownedNetworkNames.get(effectiveNetwork);
    for (const [epName, epCfg] of Object.entries(endpoints ?? {})) {
      if (epName === effectiveNetwork || epName === selectedNetworkName) {
        cleanedEndpoints[epName] = epCfg;
      }
    }
    if (!cleanedEndpoints[effectiveNetwork] && (!selectedNetworkName || !cleanedEndpoints[selectedNetworkName])) {
      cleanedEndpoints[effectiveNetwork] = {};
    }
    body.NetworkingConfig = { EndpointsConfig: cleanedEndpoints };
  }
  hostConfig.PortBindings = {};
  hostConfig.PublishAllPorts = false;
  hostConfig.Memory = requestedMem;
  hostConfig.NanoCpus = Math.round(Number.parseFloat(ctx.opts.config.cpuLimit) * 1e9);
  hostConfig.PidsLimit = ctx.opts.config.pidsLimit;
  hostConfig.CapDrop = ['ALL'];
  hostConfig.CapAdd = [...SAFE_DEFAULT_CAPS];
  hostConfig.SecurityOpt = ['no-new-privileges:true'];
  return ctx.ownedNetworkNames.get(effectiveNetwork) ?? effectiveNetwork;
}

async function createContainer(
  ctx: BrokerContext,
  res: http.ServerResponse,
  rawUrl: string,
  body: { Image: string; HostConfig: { Memory: number } },
  portKeys: string[],
  targetNetwork?: string,
): Promise<void> {
  const up = await ctx.upstream.callUpstreamJson('POST', rawUrl, body);
  if (up.status === 201 && up.data?.Id) {
    const containerId = String(up.data.Id);
    try {
      if (targetNetwork && targetNetwork !== 'none') {
        await ctx.opts.portProxy.connectToNetwork(targetNetwork);
      }
    } catch (err) {
      await ctx.upstream.callUpstreamJson('DELETE', `/containers/${encodeURIComponent(containerId)}?force=1`);
      ctx.upstream.deny(res, err instanceof Error ? err.message : 'port proxy network connection failed', 502);
      return;
    }
    try {
      await ctx.opts.portProxy.allocate(containerId, portKeys);
    } catch (err) {
      await ctx.upstream.callUpstreamJson('DELETE', `/containers/${encodeURIComponent(containerId)}?force=1`);
      ctx.upstream.deny(res, err instanceof Error ? err.message : 'port allocation failed', 429);
      return;
    }
    ctx.liveContainers.set(containerId, {
      memoryBytes: body.HostConfig.Memory,
      exposedPorts: portKeys,
      networkName: targetNetwork ?? ctx.opts.networkName,
    });
    ctx.totalCreated++;
    ctx.recordReceipt('container_create', { id: containerId, image: body.Image, ports: portKeys });
  }
  res.writeHead(up.status, up.headers);
  res.end(up.raw);
}

function validateAndRewriteMounts(ctx: BrokerContext, hostConfig: any, ryuk: boolean): string | undefined {
  const workspaceRoot = fs.existsSync(ctx.opts.workspaceDir)
    ? fs.realpathSync(ctx.opts.workspaceDir)
    : path.resolve(ctx.opts.workspaceDir);

  const validateBindSource = (source: string, target: string): { ok: boolean; rewritten?: string; readOnly?: boolean; error?: string } => {
    if (ryuk && ctx.opts.config.ryuk === 'scoped-broker' && target === '/var/run/docker.sock') {
      return { ok: true, rewritten: ctx.opts.socketPath, readOnly: false };
    }
    if (source === '/var/run/docker.sock' || target === '/var/run/docker.sock') {
      return { ok: false, error: 'mounting /var/run/docker.sock is not permitted' };
    }
    if (ctx.opts.config.workspaceMounts === 'none') {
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
      readOnly: ctx.opts.config.workspaceMounts === 'readonly',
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
      if (!source.startsWith('/') && ctx.ownedVolumes.has(source)) {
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
        if (mount.Source && !ctx.ownedVolumes.has(mount.Source)) {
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
