import { createWriteStream } from 'node:fs';
import { link, mkdtemp, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { PassThrough, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { EnclaveBrowserExecutorConfig, EnclaveServerExecutorConfig } from '../types/enclave-options';

const MIB = 1024 * 1024;

export const BROWSER_CONTROL_PORT = 9223;
export const BROWSER_GUEST_PROXY_PORT = 3128;
export const BROWSER_HOST_PROXY_VSOCK_PORT = 5003;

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

export function browserResources(browser: EnclaveBrowserExecutorConfig) {
  const memoryMib = sizeBytes(browser.memoryLimit) / MIB;
  const cpuQuotaMilli = Math.round(Number(browser.cpuLimit) * 1000);
  if (!Number.isInteger(memoryMib) || memoryMib < 256 || memoryMib > 8192) {
    throw new Error('Browser VM memory must be 256–8192 whole MiB');
  }
  if (!/^\d{1,2}$|^\d{1,2}\.\d{1,3}$/.test(browser.cpuLimit) || cpuQuotaMilli < 10 || cpuQuotaMilli > 8000) {
    throw new Error('Browser VM CPU limit must be 0.01–8 CPUs');
  }
  if (sizeBytes(browser.tmpfsLimit) + sizeBytes(browser.shmLimit) > memoryMib * MIB / 2) {
    throw new Error('Browser tmpfs and shm limits combined cannot exceed half the VM memory');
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

interface OciStagingSpec {
  image: string;
  port: number;
  tmpfsBytes: number;
  shmBytes?: number;
  proxyPort?: number;
  hostProxyVsockPort?: number;
  pidsLimit: number;
  writablePaths: readonly string[];
  envOverrides?: Record<string, string>;
}

function mergeEnv(baseEnv: string[], overrides?: Record<string, string>): string[] {
  if (!overrides) return baseEnv;
  const overrideKeys = new Set(Object.keys(overrides));
  const filtered = baseEnv.filter((entry) => {
    const idx = entry.indexOf('=');
    const key = idx >= 0 ? entry.slice(0, idx) : entry;
    return !overrideKeys.has(key);
  });
  for (const [key, value] of Object.entries(overrides)) {
    filtered.push(`${key}=${value}`);
  }
  return filtered;
}

function imageHeader(spec: OciStagingSpec, inspect: string, maxBytes: number): Buffer {
  const images = JSON.parse(inspect);
  const image = Array.isArray(images) && images.length === 1 && images[0];
  const digest = spec.image.slice(spec.image.lastIndexOf('@'));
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
  const env = mergeEnv(strings(config.Env), spec.envOverrides);
  const workingDir = text(config.WorkingDir ?? '') || '/';
  if (!argv[0] || !workingDir.startsWith('/') || env.some(entry => entry.indexOf('=') < 1)) {
    throw new Error('Invalid server image execution configuration');
  }
  const json = Buffer.from(JSON.stringify({
    argv, env, workingDir, user: text(config.User ?? ''), stopSignal: text(config.StopSignal ?? '') || 'SIGTERM',
    port: spec.port, tmpfsBytes: spec.tmpfsBytes, pidsLimit: spec.pidsLimit,
    writablePaths: spec.writablePaths,
    ...(spec.shmBytes !== undefined ? { shmBytes: spec.shmBytes } : {}),
    ...(spec.proxyPort !== undefined ? { proxyPort: spec.proxyPort } : {}),
    ...(spec.hostProxyVsockPort !== undefined ? { hostProxyVsockPort: spec.hostProxyVsockPort } : {}),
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

async function removeStagingContainers(
  docker: (args: string[], output?: Writable) => Promise<string>,
  labels: string[],
): Promise<void> {
  const filters = labels.flatMap((label, index) =>
    label === '--label' && labels[index + 1] ? ['--filter', `label=${labels[index + 1]}`] : []);
  for (const delay of [0, 100, 300, 600, 1000]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    try {
      const ids = await docker(['ps', '-aq', '--no-trunc', ...filters]);
      for (const id of ids.split(/\s+/).filter(value => /^[a-f0-9]{64}$/.test(value))) {
        await docker(['rm', '-fv', id]).catch(() => undefined);
      }
    } catch {
      // The original staging error remains authoritative; the watchdog is the
      // final recovery path if Docker cannot be reconciled here.
    }
  }
}

export async function stageServerImage(
  server: EnclaveServerExecutorConfig,
  destination: string,
  docker: (args: string[], output?: Writable) => Promise<string>,
  expiresAt: number,
  labels: string[],
): Promise<void> {
  const maxBytes = serverResources(server).memoryMib * MIB / 2;
  await stageOciImage({
    image: server.image,
    port: server.port,
    tmpfsBytes: sizeBytes(server.tmpfsLimit),
    pidsLimit: server.pidsLimit,
    writablePaths: server.writablePaths,
  }, maxBytes, destination, docker, expiresAt, labels);
}

export async function stageBrowserImage(
  browser: EnclaveBrowserExecutorConfig,
  serverPort: number,
  destination: string,
  docker: (args: string[], output?: Writable) => Promise<string>,
  expiresAt: number,
  labels: string[],
): Promise<void> {
  const maxBytes = browserResources(browser).memoryMib * MIB / 2;
  const proxyUrl = `http://127.0.0.1:${BROWSER_GUEST_PROXY_PORT}`;
  await stageOciImage({
    image: browser.image,
    port: BROWSER_CONTROL_PORT,
    tmpfsBytes: sizeBytes(browser.tmpfsLimit),
    shmBytes: sizeBytes(browser.shmLimit),
    proxyPort: BROWSER_GUEST_PROXY_PORT,
    hostProxyVsockPort: BROWSER_HOST_PROXY_VSOCK_PORT,
    pidsLimit: browser.pidsLimit,
    writablePaths: browser.writablePaths,
    envOverrides: {
      HTTP_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      HTTPS_PROXY: proxyUrl,
      https_proxy: proxyUrl,
      ALL_PROXY: proxyUrl,
      all_proxy: proxyUrl,
      NO_PROXY: '',
      no_proxy: '',
      AWF_BROWSER_PROXY_URL: proxyUrl,
      AWF_BROWSER_TARGET_ORIGIN: `http://127.0.0.1:${serverPort}`,
      AWF_BROWSER_CONTROL_PORT: String(BROWSER_CONTROL_PORT),
      AWF_BROWSER_USER_DATA_DIR: '/tmp/chromium-profile',
    },
  }, maxBytes, destination, docker, expiresAt, labels);
}

async function stageOciImage(
  spec: OciStagingSpec,
  maxBytes: number,
  destination: string,
  docker: (args: string[], output?: Writable) => Promise<string>,
  expiresAt: number,
  labels: string[],
): Promise<void> {
  const deadline = Math.min(expiresAt, Date.now() + 120_000);
  const run = (args: string[]) => bounded(() => docker(args), remaining(deadline));
  const header = imageHeader(spec, await run(['image', 'inspect', spec.image]), maxBytes);
  const dir = await mkdtemp(join(dirname(destination), '.server-oci-'));
  const raw = join(dir, 'server.raw');
  try {
    let id: string;
    try {
      id = (await run(['create', '--pull=never', '--network=none', ...labels, spec.image])).trim();
    } catch (error) {
      await removeStagingContainers(docker, labels);
      throw error;
    }
    if (!/^[a-f0-9]{64}$/.test(id)) {
      await removeStagingContainers(docker, labels);
      throw new Error('Invalid server staging container ID');
    }
    let exportError: unknown;
    try {
      const output = new PassThrough();
      const exported = bounded(() => docker(['export', id], output), remaining(deadline));
      let size = 0;
      async function* blocks() {
        yield header;
        for await (const chunk of output) {
          size += chunk.length;
          if (size > maxBytes) throw new Error('Server export outside VM staging limit');
          yield chunk;
        }
        if (!size) throw new Error('Server export is empty');
        yield Buffer.alloc((512 - (header.length + size) % 512) % 512);
      }
      const signal = AbortSignal.timeout(remaining(deadline));
      try {
        await Promise.all([
          pipeline(blocks(), createWriteStream(raw, { flags: 'wx', mode: 0o400 }), { signal }),
          exported,
        ]);
      } catch (error) {
        output.destroy();
        await exported.catch(() => undefined);
        throw error;
      }
    } catch (error) {
      exportError = error;
    }
    try {
      await bounded(() => docker(['rm', '-fv', id]), 5000);
    } catch (error) {
      await removeStagingContainers(docker, labels);
      if (exportError === undefined) throw error;
    }
    if (exportError !== undefined) throw exportError;
    /* eslint-disable security/detect-non-literal-fs-filename -- Only host-owned destination and private mkdtemp paths. */
    const { size } = await stat(raw);
    if (!size || size > maxBytes + header.length + 511) throw new Error('Server export outside VM staging limit');
    remaining(deadline);
    await link(raw, destination);
    /* eslint-enable security/detect-non-literal-fs-filename */
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
