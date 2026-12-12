import { spawn } from 'child_process';
import { once } from 'events';
import { mkdirSync } from 'fs';
import { createServer, type Server } from 'http';
import { join } from 'path';
import { Duplex } from 'stream';
import { setTimeout as sleep } from 'timers/promises';
import execa from 'execa';
import { getLocalDockerEnv } from '../docker-host';
import { logger } from '../logger';
import type { WrapperConfig } from '../types';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';
import { readEnclaveRunId, type EnclavePaths } from './paths';
import { ServerHttpBroker } from './server-http';

const active = new Map<string, () => Promise<void>>();
const relay = '/busybox';

function connect(id: string, port: number, timeoutMs: number): Duplex {
  // No TCP listener on the host. Each exec carries exactly one HTTP exchange
  // on stdin/stdout, including for images without a shell or network utilities.
  const child = spawn('docker', [
    'exec', '-i', id, relay, 'timeout', '-s', 'KILL', String(Math.ceil(timeoutMs / 1000)),
    relay, 'nc', '127.0.0.1', String(port),
  ], { env: getLocalDockerEnv(), stdio: ['pipe', 'pipe', 'ignore'], timeout: timeoutMs });
  // Node accepts a pair of Node streams; the type declaration only lists Web pairs.
  const pair = { readable: child.stdout, writable: child.stdin };
  const stream = Duplex.from(pair as unknown as Parameters<typeof Duplex.from>[0]);
  child.once('error', (error) => stream.destroy(error));
  stream.once('close', () => child.kill());
  return stream;
}

function listener(broker: ServerHttpBroker): Server {
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/request') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 256 * 1024) {
          res.writeHead(413, { Connection: 'close' }).end();
          return;
        }
        chunks.push(chunk);
      }
      const result = await broker.request(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(result));
    } catch {
      res.writeHead(400).end('Server enclave request failed');
    }
  });
  server.maxConnections = 16;
  return server;
}

async function createContainer(config: EnclaveServerExecutorConfig, paths: EnclavePaths, runId: string) {
  const options = { env: getLocalDockerEnv(), timeout: 30_000 };
  const inspect = ['image', 'inspect', '--format', '{{len .Config.Volumes}}', config.image];
  let image = await execa('docker', inspect, { ...options, reject: false });
  if (image.exitCode !== 0) {
    await execa('docker', ['pull', config.image], { ...options, timeout: 120_000 });
    image = await execa('docker', inspect, options);
  }
  if (image.stdout !== '0') throw new Error('Server enclave images cannot declare writable volumes');

  // An empty CLI config prevents automatic injection of runner proxy credentials.
  const emptyConfig = join(paths.root, 'server-docker');
  mkdirSync(emptyConfig, { mode: 0o700 });
  const { stdout: id } = await execa('docker', [
    '--config', emptyConfig, 'create', '--pull=never', '--label', `awf.enclave.run=${runId}`,
    '--runtime', config.runtime === 'docker' ? 'runc' : 'io.containerd.kata-clh.v2',
    '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--no-healthcheck', '--log-driver', 'none', '--tmpfs', '/tmp:rw,nosuid,nodev,noexec,size=64m',
    '--memory', config.memoryLimit, '--memory-swap', config.memoryLimit,
    '--cpus', config.cpuLimit, '--pids-limit', String(config.pidsLimit),
    '--mount', `type=bind,source=/usr/bin/busybox,target=${relay},readonly`, config.image,
  ], options);
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid server enclave container identity');
  return id;
}

export async function startServerEnclave(config: WrapperConfig, paths: EnclavePaths): Promise<void> {
  const server = config.enclaves?.server;
  const runId = readEnclaveRunId(paths);
  if (!server?.enabled || !runId || active.has(config.workDir)) throw new Error('Invalid server enclave run');
  if (config.dockerHostPathPrefix && config.dockerHostPathPrefix !== '/') {
    throw new Error('Server enclaves require a local Docker daemon');
  }
  mkdirSync(paths.hostExecutorDir, { mode: 0o700 });
  let socket: Server | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | undefined;
  const creating = createContainer(server, paths, runId);
  const stop = () => {
    stopping ??= (async () => {
      clearTimeout(timer);
      socket?.close();
      socket?.closeAllConnections();
      const id = await creating.catch(() => undefined);
      if (id) await execa('docker', ['rm', '-fv', id], { env: getLocalDockerEnv(), timeout: 30_000 });
      active.delete(config.workDir);
    })();
    return stopping;
  };
  active.set(config.workDir, stop);
  try {
    const id = await creating;
    if (stopping) throw new Error('Server enclave cancelled');
    timer = setTimeout(() => {
      void stop().catch(() => logger.error('Server enclave TTL cleanup failed'));
    }, server.timeout * 1000);
    await execa('docker', ['start', id], { env: getLocalDockerEnv(), timeout: 30_000 });
    const broker = new ServerHttpBroker(server, (ms) => connect(id, server.port, ms));
    const deadline = Date.now() + 30_000;
    while (!stopping && !(await broker.healthy())) {
      if (Date.now() >= deadline) throw new Error('Server enclave readiness timed out');
      await sleep(250);
    }
    if (stopping) throw new Error('Server enclave expired during startup');
    socket = listener(broker);
    socket.listen(join(paths.hostExecutorDir, 'http.sock'));
    await once(socket, 'listening');
  } catch (error) {
    await stop();
    throw error;
  }
}

export async function stopServerEnclave(config: WrapperConfig): Promise<void> {
  await active.get(config.workDir)?.();
}
