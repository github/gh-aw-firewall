import * as http from 'http';
import schema from '../../../src/awf-config-schema.json';

const { createServerHandler, serverTool, MAX_REQUEST_BYTES, MAX_RESPONSE_BYTES } = require('./server-http.js');
const limits = schema.properties.enclaves.items.properties.server.properties.limits.properties;

describe('server HTTP tool envelopes', () => {
  const socket = `.awf-http-${process.pid}.sock`;
  const broker = http.createServer();
  const handler = createServerHandler(socket);

  beforeAll(async () => {
    await new Promise<void>(resolve => broker.listen(socket, resolve));
  });
  afterAll(async () => {
    handler.close();
    await new Promise<void>(resolve => broker.close(() => resolve()));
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
});
