import { createReadStream, createWriteStream } from 'node:fs';
import { link, mkdtemp, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';

const MIB = 1024 * 1024;

function sizeBytes(value: string): number {
  const match = /^([1-9]\d{0,8})([bkmg])$/i.exec(value);
  if (!match) throw new Error('Invalid server size');
  return Number(match[1]) * 1024 ** 'bkmg'.indexOf(match[2].toLowerCase());
}

export function serverResources(server: EnclaveServerExecutorConfig) {
  const memoryMib = sizeBytes(server.memoryLimit) / MIB;
  const cpuQuotaMilli = Math.round(Number(server.cpuLimit) * 1000);
  if (!Number.isInteger(memoryMib) || memoryMib < 256 || memoryMib > 8192) {
    throw new Error('Server VM memory must be 256–8192 whole MiB');
  }
  if (!/^\d{1,2}$|^\d{1,2}\.\d{1,3}$/.test(server.cpuLimit) || cpuQuotaMilli < 10 || cpuQuotaMilli > 8000) {
    throw new Error('Server VM CPU limit must be 0.01–8 CPUs');
  }
  if (sizeBytes(server.tmpfsLimit) > memoryMib * MIB / 2) {
    throw new Error('Server tmpfs cannot exceed half the VM memory');
  }
  return { memoryMib, vcpuCount: Math.ceil(cpuQuotaMilli / 1000), cpuQuotaMilli };
}

function text(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) throw new Error('Invalid server image metadata');
  return value;
}

function strings(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new Error('Invalid server image command or environment');
  return value.map(text);
}

function imageHeader(server: EnclaveServerExecutorConfig, inspect: string, maxBytes: number): Buffer {
  const images = JSON.parse(inspect);
  const image = Array.isArray(images) && images.length === 1 && images[0];
  const digest = server.image.slice(server.image.lastIndexOf('@'));
  if (!/^@sha256:[a-f0-9]{64}$/.test(digest) ||
      !strings(image?.RepoDigests).some(ref => ref.endsWith(digest))) {
    throw new Error('Server image digest mismatch');
  }
  if (image.Os !== 'linux' || image.Architecture !== 'amd64') {
    throw new Error('Server image must target linux/amd64');
  }
  const config = image.Config;
  if (!config || (config.Volumes != null && (typeof config.Volumes !== 'object' ||
      Array.isArray(config.Volumes) || Object.keys(config.Volumes).length))) {
    throw new Error('Server image must not declare volumes');
  }
  if (!Number.isSafeInteger(image.Size) || image.Size < 0 || image.Size > maxBytes) {
    throw new Error('Server image exceeds VM staging limit');
  }
  const argv = [...strings(config.Entrypoint), ...strings(config.Cmd)];
  const env = strings(config.Env);
  const workingDir = text(config.WorkingDir ?? '') || '/';
  if (!argv[0] || !workingDir.startsWith('/') || env.some(entry => entry.indexOf('=') < 1)) {
    throw new Error('Invalid server image execution configuration');
  }
  const json = Buffer.from(JSON.stringify({
    argv, env, workingDir, user: text(config.User ?? ''), stopSignal: text(config.StopSignal ?? '') || 'SIGTERM',
    port: server.port, tmpfsBytes: sizeBytes(server.tmpfsLimit), pidsLimit: server.pidsLimit,
    writablePaths: server.writablePaths,
  }));
  if (json.length > 64 * 1024) throw new Error('Server image metadata too large');
  const length = Buffer.alloc(4);
  length.writeUInt32LE(json.length);
  return Buffer.concat([length, json]);
}

function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new Error('Server image staging timed out');
  return ms;
}

async function bounded<T>(operation: () => Promise<T>, timeout: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Server image staging timed out')), timeout);
  });
  try {
    return await Promise.race([operation(), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

export async function stageServerImage(
  server: EnclaveServerExecutorConfig,
  destination: string,
  docker: (args: string[]) => Promise<string>,
  expiresAt: number,
  labels: string[],
): Promise<void> {
  const deadline = Math.min(expiresAt, Date.now() + 120_000);
  // Reserve the other half of RAM for the kernel, server and writable mounts.
  const maxBytes = serverResources(server).memoryMib * MIB / 2;
  const run = (args: string[]) => bounded(() => docker(args), remaining(deadline));
  const header = imageHeader(server, await run(['image', 'inspect', server.image]), maxBytes);
  const dir = await mkdtemp(join(dirname(destination), '.server-oci-'));
  const archive = join(dir, 'rootfs.tar');
  const raw = join(dir, 'server.raw');
  try {
    const id = (await run(['create', '--pull=never', '--network=none', ...labels, server.image])).trim();
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid server staging container ID');
    try {
      await run(['export', '--output', archive, id]);
    } finally {
      await bounded(() => docker(['rm', '-fv', id]), 5000);
    }
    /* eslint-disable security/detect-non-literal-fs-filename -- Only host-owned destination and private mkdtemp paths. */
    const { size } = await stat(archive);
    if (!size || size > maxBytes) throw new Error('Server export outside VM staging limit');
    async function* blocks() {
      yield header;
      yield* createReadStream(archive, { end: size - 1 });
      yield Buffer.alloc((512 - (header.length + size) % 512) % 512);
    }
    const signal = AbortSignal.timeout(remaining(deadline));
    await pipeline(blocks(), createWriteStream(raw, { flags: 'wx', mode: 0o400 }), { signal });
    remaining(deadline);
    await link(raw, destination);
    /* eslint-enable security/detect-non-literal-fs-filename */
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
