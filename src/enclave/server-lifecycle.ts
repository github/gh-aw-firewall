import { spawn, type ChildProcess } from 'child_process';
import { once } from 'events';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server } from 'http';
import { join } from 'path';
import { Duplex } from 'stream';
import { setTimeout as sleep } from 'timers/promises';
import execa from 'execa';
import { getAwfDockerBinary, getLocalDockerEnv } from '../docker-host';
import { logger } from '../logger';
import { isLoopbackTcpDockerHostUri } from '../option-parsers';
import type { WrapperConfig } from '../types';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';
import { readEnclaveRunId, type EnclavePaths } from './paths';
import {
  ServerHttpBroker, ServerHttpBrokerError, type ServerHttpBrokerErrorReason, type ServerHttpConnectResult,
} from './server-http';

const active = new Map<string, () => Promise<void>>();
const relay = '/busybox';
const serverLabel = 'awf.enclave.server';
const expiryLabel = 'awf.enclave.expires-at';
const maxAdmissions = 16;
const watchdogCreateGraceSeconds = 300;

interface DockerTarget {
  endpoint: string;
}

interface ServerInstanceMetadata {
  version: 1;
  runId: string;
  expiresAt: number;
  containerId?: string;
}

function metadataPath(paths: EnclavePaths): string {
  return join(paths.root, 'server-instance.json');
}

function writeMetadata(paths: EnclavePaths, metadata: ServerInstanceMetadata): void {
  const target = metadataPath(paths);
  const temporary = `${target}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(metadata)}\n`, { mode: 0o600 });
  renameSync(temporary, target);
}

function remainingTimeout(deadline: number, ceiling: number): number {
  const remaining = Math.ceil(deadline - Date.now());
  if (remaining <= 0) throw new Error('Server enclave TTL expired during startup');
  return Math.min(ceiling, remaining);
}

async function resolveDockerTarget(deadline: number): Promise<DockerTarget> {
  const env = getLocalDockerEnv();
  if (env.DOCKER_HOST && !env.DOCKER_CONTEXT) {
    if (!isLocalDockerEndpoint(env.DOCKER_HOST)) throw new Error('Server enclaves require a local Docker daemon');
    if (env.DOCKER_HOST.startsWith('tcp://')
      && (env.DOCKER_TLS || env.DOCKER_TLS_VERIFY || env.DOCKER_CERT_PATH)) {
      throw new Error('Server enclaves do not support TLS-dependent TCP Docker hosts');
    }
    return { endpoint: env.DOCKER_HOST };
  }

  let context = env.DOCKER_CONTEXT;
  if (!context) {
    const shown = await execa(getAwfDockerBinary(), ['context', 'show'], {
      env, timeout: remainingTimeout(deadline, 30_000),
    });
    context = shown.stdout.trim();
  }
  if (!context) throw new Error('Unable to resolve the selected Docker context');
  const inspected = await execa(getAwfDockerBinary(), [
    'context', 'inspect', context, '--format', '{{json .Endpoints.docker}}',
  ], { env, timeout: remainingTimeout(deadline, 30_000) });
  let endpoint: unknown;
  try {
    endpoint = (JSON.parse(inspected.stdout) as { Host?: unknown }).Host;
  } catch {
    throw new Error('Unable to resolve the selected Docker context endpoint');
  }
  if (typeof endpoint !== 'string' || !endpoint.startsWith('unix://')) {
    throw new Error('Server enclaves require a local Docker daemon');
  }
  return { endpoint };
}

function isLocalDockerEndpoint(endpoint: string): boolean {
  return endpoint.startsWith('unix://') || isLoopbackTcpDockerHostUri(endpoint);
}

/**
 * Docker's `proxies` config injects credentials into created containers.
 * The explicit validated --host pins daemon selection, so this config can be
 * empty without changing the selected daemon context.
 */
function prepareDockerConfig(paths: EnclavePaths): string {
  const configDir = join(paths.root, 'server-docker');
  mkdirSync(configDir, { mode: 0o700, recursive: true });
  writeFileSync(join(configDir, 'config.json'), '{}\n', { mode: 0o600 });
  return configDir;
}

function dockerEnv(target: DockerTarget): NodeJS.ProcessEnv {
  const env = getLocalDockerEnv();
  delete env.DOCKER_CONTEXT;
  env.DOCKER_HOST = target.endpoint;
  return env;
}

function watchdogEnv(target: DockerTarget): NodeJS.ProcessEnv {
  const env = dockerEnv(target);
  delete env.DOCKER_CONFIG;
  return env;
}

function dockerArgs(target: DockerTarget, args: string[], configDir?: string): string[] {
  return [
    ...(configDir ? ['--config', configDir] : []),
    '--host', target.endpoint,
    ...args,
  ];
}

function isMissingContainer(errorText: string | undefined): boolean {
  return /no such (?:container|object)|not found/i.test(errorText ?? '');
}

async function sweepExpiredServerContainers(target: DockerTarget, deadline: number): Promise<void> {
  const listed = await execa(getAwfDockerBinary(), dockerArgs(target, [
    'ps', '-aq', '--no-trunc', '--filter', `label=${serverLabel}=true`,
  ]), { env: dockerEnv(target), reject: false, timeout: remainingTimeout(deadline, 30_000) });
  if (listed.exitCode !== 0) throw new Error('Failed to list orphaned server enclave containers');
  const ids = listed.stdout.split(/\s+/).filter((id) => /^[a-f0-9]{64}$/.test(id));
  for (const id of ids) {
    const inspected = await execa(getAwfDockerBinary(), dockerArgs(target, [
      'inspect', '--format', `{{json .Config.Labels}}`, id,
    ]), { env: dockerEnv(target), reject: false, timeout: remainingTimeout(deadline, 30_000) });
    if (inspected.exitCode !== 0) throw new Error('Failed to inspect orphaned server enclave container');
    let labels: Record<string, unknown> | undefined;
    try {
      labels = JSON.parse(inspected.stdout) as Record<string, unknown>;
    } catch {
      continue;
    }
    const expiry = labels?.[expiryLabel];
    if (labels?.[serverLabel] !== 'true' || typeof expiry !== 'string' || !/^\d+$/.test(expiry)
      || Number(expiry) > Date.now()) continue;
    const removed = await execa(getAwfDockerBinary(), dockerArgs(target, ['rm', '-f', id]), {
      env: dockerEnv(target), reject: false, timeout: remainingTimeout(deadline, 30_000),
    });
    if (removed.exitCode !== 0 && !isMissingContainer(removed.stderr)) {
      throw new Error('Failed to remove expired server enclave container');
    }
  }
}

async function startExpiryWatchdog(
  runId: string,
  expiresAt: number,
  target: DockerTarget,
): Promise<ChildProcess> {
  const seconds = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
  const watchdogScript = `
const { execaSync } = require('execa');
const grace = Number(process.argv[2]);
const seconds = Number(process.argv[3]);
const docker = process.argv[4];
const endpoint = process.argv[5];
const runId = process.argv[6];
const expiresAt = process.argv[7];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
(async () => {
  process.stdout.write('READY');
  if (seconds > 0) await sleep(seconds * 1000);
  let empty = 0;
  while (true) {
    let found = 0;
    try {
      const listed = execaSync(docker, [
        '--host', endpoint,
        'ps', '-aq', '--no-trunc',
        '--filter', 'label=awf.enclave.server=true',
        '--filter', \`label=awf.enclave.run=\${runId}\`,
        '--filter', \`label=awf.enclave.expires-at=\${expiresAt}\`,
      ], { reject: false });
      if (listed.exitCode === 0) {
        const ids = listed.stdout.split(/\\s+/).filter(Boolean);
        for (const id of ids) {
          if (!/^[0-9a-f]+$/.test(id)) continue;
          found = 1;
          execaSync(docker, ['--host', endpoint, 'rm', '-f', id], { reject: false });
        }
      }
    } catch {}
    if (found === 0) {
      empty += 1;
      if (empty >= grace) process.exit(0);
    } else {
      empty = 0;
    }
    await sleep(1000);
  }
})();
`;
  const child = spawn(process.execPath, [
    '-e',
    watchdogScript,
    String(watchdogCreateGraceSeconds),
    String(seconds),
    getAwfDockerBinary(),
    target.endpoint,
    runId,
    String(expiresAt),
  ], {
    detached: true,
    env: watchdogEnv(target),
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  child.on('error', (error) => logger.error('Server enclave expiry watchdog failed', error));
  await new Promise<void>((resolve, reject) => {
    let ready = false;
    child.once('error', reject);
    child.once('exit', (code) => {
      if (!ready) reject(new Error(`Server enclave expiry watchdog exited before readiness (${code})`));
    });
    child.stdout?.once('data', (chunk: Buffer) => {
      if (chunk.toString('utf8').includes('READY')) {
        ready = true;
        resolve();
        child.stdout?.destroy();
      }
    });
  });
  child.unref();
  return child;
}

function stopExpiryWatchdog(child: ChildProcess | undefined): void {
  if (!child?.pid || child.exitCode !== null || process.platform === 'win32') return;
  try {
    // detached=true gives the watcher its own process group, including sleep.
    process.kill(-child.pid, 'SIGTERM');
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ESRCH')) throw error;
  }
}

function assertExpiryWatchdogRunning(child: ChildProcess | undefined): asserts child is ChildProcess {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    throw new Error('Server enclave expiry watchdog is not running');
  }
}

function connect(
  id: string,
  port: number,
  timeoutMs: number,
  target: DockerTarget,
): ServerHttpConnectResult {
  // No TCP listener on the host. Each exec carries exactly one HTTP exchange
  // on stdin/stdout, including for images without a shell or network utilities.
  const child = spawn(getAwfDockerBinary(), dockerArgs(target, [
    'exec', '-i', id, relay, 'timeout', '-s', 'KILL', String(Math.ceil(timeoutMs / 1000)),
    relay, 'nc', '127.0.0.1', String(port),
  ]), { env: dockerEnv(target), stdio: ['pipe', 'pipe', 'ignore'], timeout: timeoutMs });
  // Node accepts a pair of Node streams; the type declaration only lists Web pairs.
  const pair = { readable: child.stdout, writable: child.stdin };
  const stream = Duplex.from(pair as unknown as Parameters<typeof Duplex.from>[0]);
  const settled = new Promise<void>((resolve, reject) => {
    child.once('error', (error) => {
      stream.destroy(error);
      reject(error);
    });
    child.once('close', () => resolve());
  });
  stream.once('close', () => child.kill());
  return { stream, settled };
}

function listener(broker: ServerHttpBroker): Server {
  let admitted = 0;
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/request') {
      res.writeHead(404).end();
      return;
    }
    const controller = new AbortController();
    req.once('aborted', () => controller.abort());
    res.once('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > 1024 * 1024) {
          controller.abort();
          res.writeHead(413, { Connection: 'close', 'Content-Type': 'application/json' })
            .end(JSON.stringify({ status: 'error', reason: 'invalid_request' }));
          return;
        }
        chunks.push(chunk);
      }
      let input: unknown;
      try {
        input = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        sendBrokerError(res, 'invalid_request');
        return;
      }
      if (admitted >= maxAdmissions) {
        sendBrokerError(res, 'rate_limited');
        return;
      }
      admitted++;
      let result: unknown;
      try {
        result = await broker.request(input, controller.signal);
      } finally {
        // Do not release this slot when the peer disconnects. The broker only
        // settles after its relay child has exited.
        admitted--;
      }
      if (controller.signal.aborted || res.destroyed) return;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(result));
    } catch (error) {
      if (controller.signal.aborted || res.destroyed) return;
      if (error instanceof ServerHttpBrokerError) {
        sendBrokerError(res, error.reason);
        return;
      }
      sendBrokerError(res, 'request_failed');
    }
  });
  server.maxConnections = 16;
  return server;
}

const brokerErrorStatus: Record<ServerHttpBrokerErrorReason, number> = {
  invalid_request: 400,
  rate_limited: 429,
  quota_exhausted: 429,
  timeout: 504,
  cancelled: 499,
  response_too_large: 502,
  request_failed: 502,
};

function sendBrokerError(res: import('http').ServerResponse, reason: ServerHttpBrokerErrorReason): void {
  if (res.destroyed) return;
  res.writeHead(brokerErrorStatus[reason], { 'Content-Type': 'application/json' })
    .end(JSON.stringify({ status: 'error', reason }));
}

async function prepareImage(config: EnclaveServerExecutorConfig, target: DockerTarget, deadline: number) {
  const options = { env: dockerEnv(target), timeout: remainingTimeout(deadline, 30_000) };
  const inspect = ['image', 'inspect', '--format', '{{len .Config.Volumes}}', config.image];
  let image = await execa(getAwfDockerBinary(), dockerArgs(target, inspect), {
    ...options, reject: false,
  });
  if (image.exitCode !== 0) {
    await execa(getAwfDockerBinary(), dockerArgs(target, ['pull', config.image]), {
      ...options, timeout: remainingTimeout(deadline, 120_000),
    });
    image = await execa(getAwfDockerBinary(), dockerArgs(target, inspect), {
      ...options, timeout: remainingTimeout(deadline, 30_000),
    });
  }
  if (image.stdout !== '0') throw new Error('Server enclave images cannot declare writable volumes');
}

async function createContainer(
  config: EnclaveServerExecutorConfig,
  runId: string,
  expiresAt: number,
  dockerConfig: string,
  target: DockerTarget,
  deadline: number,
) {
  const options = { env: dockerEnv(target), timeout: remainingTimeout(deadline, 30_000) };
  const tmpfsArgs = ['/tmp', ...config.writablePaths].flatMap((mountPath) => [
    '--tmpfs', `${mountPath}:rw,nosuid,nodev,noexec,size=${config.tmpfsLimit}`,
  ]);
  // The explicit host pins the validated daemon; the empty config omits proxies.
  const { stdout: id } = await execa(getAwfDockerBinary(), dockerArgs(target, [
    'create', '--pull=never', '--label', `awf.enclave.run=${runId}`, '--label', `${serverLabel}=true`,
    '--label', `${expiryLabel}=${expiresAt}`,
    '--runtime', config.runtime === 'docker' ? 'runc' : 'io.containerd.kata-clh.v2',
    '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--no-healthcheck', '--log-driver', 'none', ...tmpfsArgs,
    '--memory', config.memoryLimit, '--memory-swap', config.memoryLimit,
    '--cpus', config.cpuLimit, '--pids-limit', String(config.pidsLimit),
    '--mount', `type=bind,source=/usr/bin/busybox,target=${relay},readonly`, config.image,
  ], dockerConfig), options);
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
  const expiresAt = Date.now() + server.timeout * 1000;
  mkdirSync(paths.root, { mode: 0o700, recursive: true });
  mkdirSync(paths.hostExecutorDir, { mode: 0o700, recursive: true });
  const dockerConfig = prepareDockerConfig(paths);
  let socket: Server | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopping: Promise<void> | undefined;
  const metadata: ServerInstanceMetadata = { version: 1, runId, expiresAt };
  writeMetadata(paths, metadata);
  let target: DockerTarget | undefined;
  let watchdog: ChildProcess | undefined;
  let createAttempted = false;
  const stop = () => {
    stopping ??= (async () => {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (socket?.listening) socket.close();
      socket?.closeAllConnections();
      const id = await creating.catch(() => undefined);
      if (id && target) {
        const removed = await execa(getAwfDockerBinary(), dockerArgs(target, ['rm', '-fv', id], dockerConfig), {
          env: dockerEnv(target), reject: false, timeout: 30_000,
        });
        if (removed.exitCode !== 0 && !isMissingContainer(`${removed.stderr}\n${removed.stdout}`)) {
          throw new Error('Failed to remove server enclave container');
        }
        rmSync(metadataPath(paths), { force: true });
        stopExpiryWatchdog(watchdog);
      } else if (!createAttempted) {
        rmSync(metadataPath(paths), { force: true });
        stopExpiryWatchdog(watchdog);
      }
    })();
    void stopping.finally(() => active.delete(config.workDir)).catch(() => undefined);
    return stopping;
  };
  const creating: Promise<string> = (async () => {
    target = await resolveDockerTarget(expiresAt);
    if (stopping || Date.now() >= expiresAt) throw new Error('Server enclave TTL expired during startup');
    // Arm before create: if AWF dies after Docker allocates the container,
    // the independent process discovers it by its run/expiry labels.
    watchdog = await startExpiryWatchdog(runId, expiresAt, target);
    watchdog.once('exit', () => {
      if (Date.now() < expiresAt && !stopping) {
        void stop().catch(() => logger.error('Server enclave watchdog failure cleanup failed'));
      }
    });
    assertExpiryWatchdogRunning(watchdog);
    if (stopping || Date.now() >= expiresAt) throw new Error('Server enclave TTL expired during startup');
    await sweepExpiredServerContainers(target, expiresAt);
    if (stopping || Date.now() >= expiresAt) throw new Error('Server enclave TTL expired during startup');
    await prepareImage(server, target, expiresAt);
    if (stopping || Date.now() >= expiresAt) throw new Error('Server enclave TTL expired during startup');
    remainingTimeout(expiresAt, 30_000);
    assertExpiryWatchdogRunning(watchdog);
    createAttempted = true;
    const id = await createContainer(server, runId, expiresAt, dockerConfig, target, expiresAt);
    metadata.containerId = id;
    writeMetadata(paths, metadata);
    return id;
  })();
  active.set(config.workDir, stop);
  timer = setTimeout(() => {
    void stop().catch(() => logger.error('Server enclave TTL cleanup failed'));
  }, Math.max(0, expiresAt - Date.now()));
  try {
    const id = await creating;
    if (stopping || Date.now() >= expiresAt) {
      await stop();
      throw new Error('Server enclave TTL expired during startup');
    }
    await execa(getAwfDockerBinary(), dockerArgs(target!, ['start', id], dockerConfig), {
      env: dockerEnv(target!), timeout: remainingTimeout(expiresAt, 30_000),
    });
    if (stopping || Date.now() >= expiresAt) throw new Error('Server enclave TTL expired during startup');
    const broker = new ServerHttpBroker(server, (ms) => connect(id, server.port, ms, target!));
    const deadline = Math.min(Date.now() + server.readinessTimeout * 1000, expiresAt);
    while (!stopping && !(await broker.healthy())) {
      if (Date.now() >= deadline) {
        throw new Error(Date.now() >= expiresAt
          ? 'Server enclave TTL expired during startup'
          : 'Server enclave readiness timed out');
      }
      await sleep(Math.min(250, deadline - Date.now()));
    }
    if (stopping || Date.now() >= expiresAt) throw new Error('Server enclave expired during startup');
    socket = listener(broker);
    socket.listen(join(paths.hostExecutorDir, 'http.sock'));
    await once(socket, 'listening');
    if (stopping || Date.now() >= expiresAt) {
      await stop();
      throw new Error('Server enclave expired during startup');
    }
  } catch (error) {
    try {
      await stop();
    } catch (cleanupError) {
      logger.error('Server enclave startup cleanup failed', cleanupError);
    }
    throw error;
  }
}

export async function stopServerEnclave(config: WrapperConfig): Promise<void> {
  await active.get(config.workDir)?.();
}
