export interface PortBinding {
  containerPortKey: string;
  containerPort: number;
  hostPort: number;
}

export interface AllocatedPort extends PortBinding {
  hostIp: string;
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

export function normalizePortKey(rawKey: string): string {
  return rawKey.includes('/') ? rawKey : `${rawKey}/tcp`;
}

export class PortBindings<T extends PortBinding> {
  private readonly entries = new Map<string, T[]>();
  private totalAllocated = 0;

  constructor(private readonly maxPorts: number) {}

  checkCapacity(count: number): void {
    if (this.totalAllocated + count > this.maxPorts) {
      throw new Error(`Testcontainers port limit (${this.maxPorts}) exceeded`);
    }
  }

  find(containerId: string, key: string): T | undefined {
    return this.entries.get(containerId)?.find((entry) => entry.containerPortKey === key);
  }

  add(containerId: string, bindings: T[]): void {
    const entries = this.entries.get(containerId) ?? [];
    this.entries.set(containerId, entries);
    for (const binding of bindings) {
      if (!this.find(containerId, binding.containerPortKey)) {
        entries.push(binding);
        this.totalAllocated++;
      }
    }
  }

  getDockerPortMap(containerId: string, hostIp: string): Record<string, Array<{ HostIp: string; HostPort: string }>> {
    const out: Record<string, Array<{ HostIp: string; HostPort: string }>> = {};
    for (const entry of this.entries.get(containerId) ?? []) {
      out[entry.containerPortKey] = [{ HostIp: hostIp, HostPort: String(entry.hostPort) }];
    }
    return out;
  }

  release(containerId: string): T[] | undefined {
    const entries = this.entries.get(containerId);
    if (!entries) return;
    this.entries.delete(containerId);
    this.totalAllocated -= entries.length;
    return entries;
  }

  containerIds(): string[] {
    return [...this.entries.keys()];
  }

  clear(): void {
    this.entries.clear();
    this.totalAllocated = 0;
  }
}
