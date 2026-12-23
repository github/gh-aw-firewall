import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as path from 'path';
import execa from 'execa';
import { getAwfDockerBinary } from '../docker-host';
import { logger } from '../logger';
import { dockerArgs, dockerEnv, type DockerTarget } from './server-docker-target';

export interface AllocatedPort {
  containerPortKey: string;
  containerPort: number;
  hostIp: string;
  hostPort: number;
}

export interface TestcontainersPortProxyLike {
  readonly hostIp: string;
  allocate(containerId: string, containerPortKeys: string[]): Promise<AllocatedPort[]>;
  connectToNetwork(networkName: string): Promise<void>;
  setTarget(containerId: string, containerIp: string): void | Promise<void>;
  getDockerPortMap(containerId: string): Record<string, Array<{ HostIp: string; HostPort: string }>>;
  releaseContainer(containerId: string): Promise<void>;
  close(): Promise<void>;
}

interface PortBindingEntry {
  containerPortKey: string;
  containerPort: number;
  hostPort: number;
  server: net.Server;
  sockets: Set<net.Socket>;
}

/**
 * Ephemeral TCP forwarder bound strictly to the run's internal Docker bridge
 * gateway IP (never 0.0.0.0). Each exposed Testcontainers port gets a unique
 * ephemeral port on `bindIp`, satisfying concurrent containers and Kafka
 * advertised-listener checks without publishing any runner host ports.
 */
export class TestcontainersPortProxy implements TestcontainersPortProxyLike {
  private readonly bindings = new Map<string, PortBindingEntry[]>();
  private readonly targets = new Map<string, string>();
  private totalAllocated = 0;

  constructor(
    private readonly bindIp: string,
    private readonly maxPorts: number,
  ) {}

  get hostIp(): string {
    return this.bindIp;
  }

  connectToNetwork(_networkName: string): Promise<void> {
    return Promise.resolve();
  }

  async allocate(containerId: string, containerPortKeys: string[]): Promise<AllocatedPort[]> {
    const existing = this.bindings.get(containerId) ?? [];
    const results: AllocatedPort[] = [];

    for (const rawKey of containerPortKeys) {
      const normalizedKey = rawKey.includes('/') ? rawKey : `${rawKey}/tcp`;
      const [portStr, proto] = normalizedKey.split('/');
      if (proto && proto !== 'tcp') continue;
      const containerPort = Number.parseInt(portStr, 10);
      if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) continue;

      const already = existing.find((entry) => entry.containerPortKey === normalizedKey);
      if (already) {
        results.push({
          containerPortKey: normalizedKey,
          containerPort,
          hostIp: this.bindIp,
          hostPort: already.hostPort,
        });
        continue;
      }

      if (this.totalAllocated >= this.maxPorts) {
        throw new Error(`Testcontainers port limit (${this.maxPorts}) exceeded`);
      }

      const sockets = new Set<net.Socket>();
      const server = net.createServer((client) => {
        const targetIp = this.targets.get(containerId);
        if (!targetIp) {
          client.destroy();
          return;
        }
        sockets.add(client);
        const upstream = net.connect({ host: targetIp, port: containerPort });
        sockets.add(upstream);

        client.pipe(upstream);
        upstream.pipe(client);

        const cleanup = () => {
          sockets.delete(client);
          sockets.delete(upstream);
          client.destroy();
          upstream.destroy();
        };
        client.on('error', cleanup);
        upstream.on('error', cleanup);
        client.on('close', cleanup);
        upstream.on('close', cleanup);
      });

      const hostPort = await new Promise<number>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, this.bindIp, () => {
          server.removeListener('error', reject);
          const addr = server.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('Failed to resolve ephemeral port proxy address'));
            return;
          }
          resolve(addr.port);
        });
      });

      const entry: PortBindingEntry = {
        containerPortKey: normalizedKey,
        containerPort,
        hostPort,
        server,
        sockets,
      };
      existing.push(entry);
      this.totalAllocated++;
      results.push({
        containerPortKey: normalizedKey,
        containerPort,
        hostIp: this.bindIp,
        hostPort,
      });
    }

    this.bindings.set(containerId, existing);
    return results;
  }

  setTarget(containerId: string, containerIp: string): void {
    this.targets.set(containerId, containerIp);
  }

  getDockerPortMap(containerId: string): Record<string, Array<{ HostIp: string; HostPort: string }>> {
    const entries = this.bindings.get(containerId);
    const out: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
    if (!entries) return out;
    for (const entry of entries) {
      out[entry.containerPortKey] = [{
        HostIp: this.bindIp,
        HostPort: String(entry.hostPort),
      }];
    }
    return out;
  }

  async releaseContainer(containerId: string): Promise<void> {
    this.targets.delete(containerId);
    const entries = this.bindings.get(containerId);
    if (!entries) return;
    this.bindings.delete(containerId);
    this.totalAllocated = Math.max(0, this.totalAllocated - entries.length);
    await Promise.all(entries.map((entry) => closeServer(entry)));
  }

  async close(): Promise<void> {
    const ids = [...this.bindings.keys()];
    await Promise.all(ids.map((id) => this.releaseContainer(id)));
    this.targets.clear();
    this.totalAllocated = 0;
  }
}

function closeServer(entry: PortBindingEntry): Promise<void> {
  for (const sock of entry.sockets) {
    try {
      sock.destroy();
    } catch {
      // ignore
    }
  }
  entry.sockets.clear();
  return new Promise((resolve) => {
    entry.server.close((err) => {
      if (err) logger.debug(`Testcontainers port proxy close error: ${err.message}`);
      resolve();
    });
  });
}

const CONTAINER_PROXY_SCRIPT = `'use strict';
const fs = require('fs');
const http = require('http');
const net = require('net');

const ctlSock = '/run/tc-proxy/ctl.sock';
try { fs.unlinkSync(ctlSock); } catch {}

const bindings = new Map();
const targets = new Map();

function closeEntry(entry) {
  for (const s of entry.sockets) {
    try { s.destroy(); } catch {}
  }
  entry.sockets.clear();
  return new Promise((resolve) => entry.server.close(() => resolve()));
}

async function handleAllocate(containerId, ports) {
  const existing = bindings.get(containerId) || [];
  const results = [];
  for (const rawKey of ports) {
    const key = rawKey.includes('/') ? rawKey : rawKey + '/tcp';
    const [portStr, proto] = key.split('/');
    if (proto && proto !== 'tcp') continue;
    const containerPort = Number.parseInt(portStr, 10);
    if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) continue;
    const already = existing.find((e) => e.key === key);
    if (already) {
      results.push({ containerPortKey: key, containerPort, hostPort: already.hostPort });
      continue;
    }
    const sockets = new Set();
    const server = net.createServer((client) => {
      const targetIp = targets.get(containerId);
      if (!targetIp) { client.destroy(); return; }
      sockets.add(client);
      const upstream = net.connect({ host: targetIp, port: containerPort });
      sockets.add(upstream);
      client.pipe(upstream);
      upstream.pipe(client);
      const cleanup = () => {
        sockets.delete(client);
        sockets.delete(upstream);
        client.destroy();
        upstream.destroy();
      };
      client.on('error', cleanup);
      upstream.on('error', cleanup);
      client.on('close', cleanup);
      upstream.on('close', cleanup);
    });
    const hostPort = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '0.0.0.0', () => {
        server.removeListener('error', reject);
        resolve(server.address().port);
      });
    });
    existing.push({ key, containerPort, hostPort, server, sockets });
    results.push({ containerPortKey: key, containerPort, hostPort });
  }
  bindings.set(containerId, existing);
  return results;
}

const ctl = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200);
    res.end('ok');
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  try {
    if (req.method === 'POST' && req.url === '/allocate') {
      const allocated = await handleAllocate(body.containerId, body.ports || []);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ allocated }));
      return;
    }
    if (req.method === 'POST' && req.url === '/target') {
      targets.set(body.containerId, body.targetIp);
      res.writeHead(200);
      res.end('ok');
      return;
    }
    if (req.method === 'POST' && req.url === '/release') {
      targets.delete(body.containerId);
      const entries = bindings.get(body.containerId) || [];
      bindings.delete(body.containerId);
      await Promise.all(entries.map(closeEntry));
      res.writeHead(200);
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
});

ctl.listen(ctlSock, () => {
  try { fs.chmodSync(ctlSock, 0o666); } catch {}
});
process.on('SIGTERM', () => process.exit(0));
`;

export interface ContainerPortProxyOptions {
  target: DockerTarget;
  runId: string;
  networkName: string;
  controlDir: string;
  proxyImage: string;
  maxPorts: number;
}

/**
 * Container-resident TCP port proxy attached to the run's internal
 * Testcontainers bridge (`awf-tc-*`) and joined to selected service networks
 * on demand. Keeps traffic container-to-container with zero host TCP ports.
 */
export class ContainerTestcontainersPortProxy implements TestcontainersPortProxyLike {
  private readonly containerName: string;
  private readonly controlSockPath: string;
  private readonly bindings = new Map<string, Array<{ containerPortKey: string; containerPort: number; hostPort: number }>>();
  private readonly connectedNetworks = new Set<string>();
  private totalAllocated = 0;
  private proxyIp = '';

  constructor(private readonly opts: ContainerPortProxyOptions) {
    this.containerName = `awf-tc-proxy-${opts.runId.slice(0, 12)}`;
    this.controlSockPath = path.join(opts.controlDir, 'ctl.sock');
    this.connectedNetworks.add(opts.networkName);
  }

  get hostIp(): string {
    return this.proxyIp;
  }

  async start(): Promise<string> {
    fs.mkdirSync(this.opts.controlDir, { recursive: true });
    fs.chmodSync(this.opts.controlDir, 0o777);
    const scriptPath = path.join(this.opts.controlDir, 'proxy.cjs');
    fs.writeFileSync(scriptPath, CONTAINER_PROXY_SCRIPT, { mode: 0o644 });

    const env = dockerEnv(this.opts.target);
    const bin = getAwfDockerBinary();
    await execa(bin, dockerArgs(this.opts.target, ['rm', '-f', this.containerName]), {
      env, reject: false, timeout: 15_000,
    });

    await execa(bin, dockerArgs(this.opts.target, [
      'run', '-d',
      '--name', this.containerName,
      '--network', this.opts.networkName,
      '--read-only',
      '--cap-drop', 'ALL',
      '--security-opt', 'no-new-privileges:true',
      '--memory', '128m',
      '--pids-limit', '64',
      '--label', `com.github.awf.enclave.tc-proxy=${this.opts.runId}`,
      '-v', `${this.opts.controlDir}:/run/tc-proxy:rw`,
      '--entrypoint', 'node',
      this.opts.proxyImage,
      '/run/tc-proxy/proxy.cjs',
    ]), { env, timeout: 30_000 });

    const inspected = await execa(bin, dockerArgs(this.opts.target, [
      'inspect', this.containerName,
      '--format', `{{(index .NetworkSettings.Networks "${this.opts.networkName}").IPAddress}}`,
    ]), { env, timeout: 15_000 });

    const ip = inspected.stdout.trim();
    if (!/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)) {
      await this.close();
      throw new Error(`Failed to resolve Testcontainers port proxy IP on "${this.opts.networkName}": "${ip}"`);
    }
    this.proxyIp = ip;

    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      try {
        const res = await this.ctlRequest('GET', '/health');
        if (res.status === 200) return this.proxyIp;
      } catch {
        // retry until ready
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    await this.close();
    throw new Error('Testcontainers port proxy container did not become healthy in time');
  }

  async allocate(containerId: string, containerPortKeys: string[]): Promise<AllocatedPort[]> {
    const existing = this.bindings.get(containerId) ?? [];
    const newKeys = containerPortKeys.filter((rawKey) => {
      const normalized = rawKey.includes('/') ? rawKey : `${rawKey}/tcp`;
      const [, proto] = normalized.split('/');
      if (proto && proto !== 'tcp') return false;
      return !existing.some((e) => e.containerPortKey === normalized);
    });
    if (this.totalAllocated + newKeys.length > this.opts.maxPorts) {
      throw new Error(`Testcontainers port limit (${this.opts.maxPorts}) exceeded`);
    }

    const res = await this.ctlRequest('POST', '/allocate', { containerId, ports: containerPortKeys });
    if (res.status !== 200) {
      throw new Error(`Testcontainers port proxy allocate failed (${res.status}): ${res.raw}`);
    }
    const parsed = JSON.parse(res.raw) as { allocated: Array<{ containerPortKey: string; containerPort: number; hostPort: number }> };
    const merged = [...existing];
    for (const item of parsed.allocated) {
      if (!merged.some((e) => e.containerPortKey === item.containerPortKey)) {
        merged.push(item);
        this.totalAllocated++;
      }
    }
    this.bindings.set(containerId, merged);
    return parsed.allocated.map((item) => ({
      ...item,
      hostIp: this.proxyIp,
    }));
  }

  async connectToNetwork(networkName: string): Promise<void> {
    if (this.connectedNetworks.has(networkName)) return;
    await execa(getAwfDockerBinary(), dockerArgs(this.opts.target, [
      'network', 'connect', networkName, this.containerName,
    ]), { env: dockerEnv(this.opts.target), timeout: 15_000 });
    this.connectedNetworks.add(networkName);
  }

  async setTarget(containerId: string, containerIp: string): Promise<void> {
    const res = await this.ctlRequest('POST', '/target', { containerId, targetIp: containerIp });
    if (res.status !== 200) {
      throw new Error(`Testcontainers port proxy setTarget failed (${res.status}): ${res.raw}`);
    }
  }

  getDockerPortMap(containerId: string): Record<string, Array<{ HostIp: string; HostPort: string }>> {
    const entries = this.bindings.get(containerId);
    const out: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
    if (!entries) return out;
    for (const entry of entries) {
      out[entry.containerPortKey] = [{
        HostIp: this.proxyIp,
        HostPort: String(entry.hostPort),
      }];
    }
    return out;
  }

  async releaseContainer(containerId: string): Promise<void> {
    const entries = this.bindings.get(containerId);
    if (!entries) return;
    this.bindings.delete(containerId);
    this.totalAllocated = Math.max(0, this.totalAllocated - entries.length);
    try {
      await this.ctlRequest('POST', '/release', { containerId });
    } catch {
      // best effort during teardown
    }
  }

  async close(): Promise<void> {
    this.bindings.clear();
    this.totalAllocated = 0;
    const env = dockerEnv(this.opts.target);
    await execa(getAwfDockerBinary(), dockerArgs(this.opts.target, ['rm', '-f', this.containerName]), {
      env, reject: false, timeout: 15_000,
    });
    try {
      fs.rmSync(this.opts.controlDir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }

  private ctlRequest(method: string, urlPath: string, body?: unknown): Promise<{ status: number; raw: string }> {
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    return new Promise((resolve, reject) => {
      const req = http.request({
        socketPath: this.controlSockPath,
        method,
        path: urlPath,
        headers: payload ? {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        } : undefined,
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({
          status: res.statusCode ?? 500,
          raw: Buffer.concat(chunks).toString('utf8'),
        }));
      });
      req.on('error', reject);
      req.setTimeout(5_000, () => req.destroy(new Error('port proxy control timeout')));
      if (payload) req.write(payload);
      req.end();
    });
  }
}
