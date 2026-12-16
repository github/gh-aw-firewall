import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { TestcontainersBroker } from './testcontainers-broker';
import { TestcontainersPortProxy } from './testcontainers-port-proxy';

describe('broker route denials', () => {
  it.each([
    ['/events', {}, 403, 'endpoint POST /events is not permitted'],
    ['/containers/unknown', {}, 403, 'endpoint POST /containers/unknown is not permitted'],
    ['/volumes/create', { Driver: 'other' }, 403, 'volume driver "other" is not permitted'],
    ['/containers/create', { Image: 'redis', HostConfig: { PidMode: 'host' } }, 403, 'HostConfig.PidMode is not permitted'],
    ['/containers/create', { Image: 'redis' }, 429, 'aggregate memory limit (64m) exceeded'],
  ] as const)('returns and records POST %s denial: %s', async (endpoint, body, status, reason) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-tc-'));
    const socketPath = path.join(dir, 'broker.sock');
    const receiptsPath = path.join(dir, 'receipts.jsonl');
    const defaults = normalizeEnclavesConfig([{ testcontainers: {} }])!.testcontainers!;
    const broker = new TestcontainersBroker({
      runId: 'test-run',
      config: { ...defaults, receipts: true, memoryLimit: '128m', totalMemoryLimit: '64m' },
      upstreamEndpoint: `unix://${dir}/unused.sock`,
      socketPath,
      networkName: 'test-network',
      workspaceDir: dir,
      defaultAllowedRegistries: ['docker.io'],
      portProxy: new TestcontainersPortProxy('127.0.0.1', 1),
      receiptsPath,
    });
    try {
      await broker.start();
      const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
        const req = http.request({ socketPath, method: 'POST', path: `/v1.45${endpoint}` }, resolve);
        req.on('error', reject);
        req.end(JSON.stringify(body));
      });
      let payload = '';
      for await (const chunk of response) payload += chunk;
      expect(response.statusCode).toBe(status);
      expect(JSON.parse(payload)).toEqual({ message: `AWF testcontainers broker denied: ${reason}` });
      expect(JSON.parse(fs.readFileSync(receiptsPath, 'utf8'))).toMatchObject({
        runId: 'test-run', action: 'denied', status, reason,
      });
    } finally {
      await broker.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
