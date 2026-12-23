import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import execa from 'execa';
import { getAwfDockerBinary } from '../../docker-host';
import { dockerArgs, dockerEnv, type DockerTarget } from '../server-docker-target';
import { CONTAINER_PROXY_SCRIPT } from './container-script';
import { normalizePortKey, PortBindings, type AllocatedPort, type PortBinding, type TestcontainersPortProxyLike } from './shared';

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
  private readonly bindings: PortBindings<PortBinding>;
  private readonly connectedNetworks = new Set<string>();
  private proxyIp = '';

  constructor(private readonly opts: ContainerPortProxyOptions) {
    this.bindings = new PortBindings(opts.maxPorts);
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
    const newKeys = containerPortKeys.filter((rawKey) => {
      const normalized = normalizePortKey(rawKey);
      const [, proto] = normalized.split('/');
      if (proto && proto !== 'tcp') return false;
      return !this.bindings.find(containerId, normalized);
    });
    this.bindings.checkCapacity(newKeys.length);

    const res = await this.ctlRequest('POST', '/allocate', { containerId, ports: containerPortKeys });
    if (res.status !== 200) {
      throw new Error(`Testcontainers port proxy allocate failed (${res.status}): ${res.raw}`);
    }
    const parsed = JSON.parse(res.raw) as { allocated: PortBinding[] };
    this.bindings.add(containerId, parsed.allocated);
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
    return this.bindings.getDockerPortMap(containerId, this.proxyIp);
  }

  async releaseContainer(containerId: string): Promise<void> {
    if (!this.bindings.release(containerId)) return;
    try {
      await this.ctlRequest('POST', '/release', { containerId });
    } catch {
      // best effort during teardown
    }
  }

  async close(): Promise<void> {
    this.bindings.clear();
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
