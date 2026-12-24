import * as net from 'net';
import { logger } from '../../logger';
import { normalizePortKey, PortBindings, type AllocatedPort, type PortBinding, type TestcontainersPortProxyLike } from './shared';

interface PortBindingEntry extends PortBinding {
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
  private readonly bindings: PortBindings<PortBindingEntry>;
  private readonly targets = new Map<string, string>();

  constructor(private readonly bindIp: string, maxPorts: number) {
    this.bindings = new PortBindings(maxPorts);
  }

  get hostIp(): string {
    return this.bindIp;
  }

  connectToNetwork(_networkName: string): Promise<void> {
    return Promise.resolve();
  }

  async allocate(containerId: string, containerPortKeys: string[]): Promise<AllocatedPort[]> {
    const results: AllocatedPort[] = [];

    for (const rawKey of containerPortKeys) {
      const normalizedKey = normalizePortKey(rawKey);
      const [portStr, proto] = normalizedKey.split('/');
      if (proto && proto !== 'tcp') continue;
      const containerPort = Number.parseInt(portStr, 10);
      if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) continue;

      let entry = this.bindings.find(containerId, normalizedKey);
      if (!entry) {
        this.bindings.checkCapacity(1);
        const created = await this.listen(containerId, normalizedKey, containerPort);
        const existing = this.bindings.find(containerId, normalizedKey);
        if (existing) {
          await closeServer(created);
          entry = existing;
        } else {
          entry = created;
          this.bindings.add(containerId, [entry]);
        }
      }
      results.push({
        containerPortKey: normalizedKey,
        containerPort,
        hostIp: this.bindIp,
        hostPort: entry.hostPort,
      });
    }

    return results;
  }

  private async listen(containerId: string, containerPortKey: string, containerPort: number): Promise<PortBindingEntry> {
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
    return { containerPortKey, containerPort, hostPort, server, sockets };
  }

  setTarget(containerId: string, containerIp: string): void {
    this.targets.set(containerId, containerIp);
  }

  getDockerPortMap(containerId: string): Record<string, Array<{ HostIp: string; HostPort: string }>> {
    return this.bindings.getDockerPortMap(containerId, this.bindIp);
  }

  async releaseContainer(containerId: string): Promise<void> {
    this.targets.delete(containerId);
    const entries = this.bindings.release(containerId);
    if (!entries) return;
    await Promise.all(entries.map(closeServer));
  }

  async close(): Promise<void> {
    const ids = this.bindings.containerIds();
    await Promise.all(ids.map((id) => this.releaseContainer(id)));
    this.targets.clear();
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
