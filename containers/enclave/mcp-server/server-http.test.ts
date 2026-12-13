import * as http from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import schema from '../../../src/awf-config-schema.json';

const {
  createServerHandler, serverTool, MAX_REQUEST_BYTES, MAX_TRANSPORT_BYTES, MAX_RESPONSE_BYTES,
} = require('./server-http.js');
const { createMcpServer } = require('./server.js');
const limits = schema.properties.enclaves.items.properties.server.properties.limits.properties;

describe('server HTTP tool envelopes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'awf-http-'));
  const socket = join(dir, 'broker.sock');
  const broker = http.createServer();
  const handler = createServerHandler(socket);

  beforeAll(async () => {
    await new Promise<void>(resolve => broker.listen(socket, resolve));
  });
  afterAll(async () => {
    try {
      handler.close();
      await new Promise<void>(resolve => broker.close(() => resolve()));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('advertises optional encoding and raw path fields', () => {
    expect(serverTool.inputSchema).toMatchObject({
      required: ['path'],
      properties: {
        bodyEncoding: { type: 'string', enum: ['utf8', 'base64'] },
        rawPath: { type: 'boolean' },
      },
    });
  });

  it.each(['base64', 'utf8'] as const)('fits maximum %s bodies and preserves the receipt', async bodyEncoding => {
    const body = (size: number) => Buffer.alloc(size, bodyEncoding === 'base64' ? 255 : 0).toString(bodyEncoding);
    const args = {
      method: 'POST', path: '/a/../b', rawPath: true, bodyEncoding,
      body: body(limits.max_request_bytes.maximum),
    };
    const reply = {
      status: 200, headers: {}, body: body(limits.max_response_bytes.maximum),
      ...(bodyEncoding === 'base64' && { bodyEncoding }), receipt: { requestSha256: 'a'.repeat(64) },
    };
    let received;
    broker.once('request', async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      received = JSON.parse(Buffer.concat(chunks).toString());
      res.end(JSON.stringify(reply));
    });
    const result = await handler.handle(args);
    expect(received).toEqual(args);
    expect(result.structuredContent).toEqual(reply);
    expect(result.content[0].text).toBe(JSON.stringify(reply));
  });

  it('distinguishes oversized request and response envelopes', async () => {
    expect(await handler.handle({ path: '/', body: 'x'.repeat(MAX_REQUEST_BYTES) })).toMatchObject({
      isError: true, structuredContent: { reason: 'invalid_request' },
    });
    broker.once('request', (_req, res) => res.end(Buffer.alloc(MAX_RESPONSE_BYTES + 1)));
    expect(await handler.handle({ path: '/' })).toMatchObject({
      isError: true, structuredContent: { reason: 'response_too_large' },
    });
  });

  it('enforces argument and transport limits through the MCP HTTP server', async () => {
    const capability = 'test-capability';
    const server = createMcpServer({ capability, handlers: { [serverTool.name]: handler } });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test listener');
    const call = (body: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      const request = http.request({
        host: '127.0.0.1', port: address.port, path: '/mcp', method: 'POST',
        headers: { authorization: 'Bearer ' + capability },
      }, response => {
        const chunks: Buffer[] = [];
        response.on('data', chunk => chunks.push(chunk));
        response.on('end', () => resolve({
          status: response.statusCode || 0, body: Buffer.concat(chunks).toString(),
        }));
      });
      request.on('error', reject);
      request.end(body);
    });
    const args = (size: number) => ({
      path: '/', body: 'x'.repeat(size - Buffer.byteLength(JSON.stringify({ path: '/', body: '' }))),
    });
    const message = (size: number) => JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: serverTool.name, arguments: args(size) },
    });
    try {
      broker.once('request', (req, res) => {
        req.resume();
        req.on('end', () => res.end('{"status":200}'));
      });
      const atLimit = await call(message(MAX_REQUEST_BYTES));
      expect(atLimit.status).toBe(200);
      expect(JSON.parse(atLimit.body).result.structuredContent).toEqual({ status: 200 });

      const oversized = await call(message(MAX_REQUEST_BYTES + 1));
      expect(oversized.status).toBe(200);
      expect(JSON.parse(oversized.body).result).toMatchObject({
        isError: true, structuredContent: { status: 'error', reason: 'invalid_request' },
      });

      const overTransport = await call(message(MAX_TRANSPORT_BYTES + 1));
      expect(overTransport.status).toBe(400);
      expect(JSON.parse(overTransport.body).error.code).toBe(-32700);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
