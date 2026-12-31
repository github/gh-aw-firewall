import { spawn } from 'child_process';
import { createServer, type Server } from 'http';
import { Duplex } from 'stream';
import { getAwfDockerBinary } from '../docker-host';
import { createRequestAbortController, readBoundedJsonBody } from './http-json-body';
import { relay } from './server-container';
import { dockerArgs, dockerEnv, type DockerTarget } from './server-docker-target';
import {
  type ServerHttpBroker, ServerHttpBrokerError, ServerHttpConnectError,
  type ServerHttpBrokerErrorReason, type ServerHttpConnectResult,
} from './server-http';

const maxAdmissions = 16;

export function connect(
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
  let spawned = false;
  child.once('spawn', () => { spawned = true; });
  const settled = new Promise<void>((resolve, reject) => {
    child.once('error', (error) => {
      const failure = spawned ? error : new ServerHttpConnectError(error.message);
      stream.destroy(failure);
      reject(failure);
    });
    child.once('close', () => resolve());
  });
  stream.once('close', () => child.kill());
  return { stream, settled };
}

export function listener(broker: ServerHttpBroker): Server {
  let admitted = 0;
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/request') {
      res.writeHead(404).end();
      return;
    }
    const controller = createRequestAbortController(req, res);
    try {
      const input = await readBoundedJsonBody(req, res, { maxBytes: 1024 * 1024, abortOnOverflow: controller });
      if (input === undefined) return;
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
