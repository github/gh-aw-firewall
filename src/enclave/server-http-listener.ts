import { spawn } from 'child_process';
import { createServer, type Server } from 'http';
import { Duplex } from 'stream';
import { getAwfDockerBinary } from '../docker-host';
import { relay } from './server-container';
import { dockerArgs, dockerEnv, type DockerTarget } from './server-docker-target';
import {
  type ServerHttpBroker, ServerHttpBrokerError, type ServerHttpBrokerErrorReason, type ServerHttpConnectResult,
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

export function listener(broker: ServerHttpBroker): Server {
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
