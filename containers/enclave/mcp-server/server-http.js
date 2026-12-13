'use strict';

const stringMap = { type: 'object', additionalProperties: { type: 'string' } };
// Server limits in awf-config-schema.json. JSON escaping can expand a byte
// sixfold (more than base64); reserve the rest for headers, framing and receipts.
const MAX_REQUEST_BYTES = 8 * (128 * 1024);
// Bound the JSON-RPC wrapper separately so oversized arguments reach the tool.
const MAX_TRANSPORT_BYTES = MAX_REQUEST_BYTES + 64 * 1024;
const MAX_RESPONSE_BYTES = 8 * (256 * 1024);
const errorReasons = new Set([
  'invalid_request', 'rate_limited', 'quota_exhausted', 'timeout',
  'cancelled', 'response_too_large', 'request_failed',
]);
function toolError(reason) {
  const result = { status: 'error', reason };
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
    isError: true,
  };
}
const serverTool = Object.freeze({
  name: 'enclave_http_request',
  description: 'Send an HTTP request to the configured enclave server using an origin-relative path starting with /.',
  inputSchema: {
    type: 'object',
    properties: {
      method: { type: 'string' },
      path: { type: 'string' },
      rawPath: { type: 'boolean' },
      query: stringMap,
      headers: stringMap,
      body: { type: 'string' },
      bodyEncoding: { type: 'string', enum: ['utf8', 'base64'] },
      redirect: { type: 'string', enum: ['manual', 'follow', 'error'] },
      timeoutMs: { type: 'number' },
    },
    required: ['path'],
    additionalProperties: false,
  },
});

async function forward(socketPath, args, signal) {
  const http = require('node:http');
  const body = Buffer.from(JSON.stringify(args));
  if (body.length > MAX_REQUEST_BYTES) return toolError('invalid_request');
  // Only the JSON payload comes from the caller. The broker owns validation,
  // destination selection and all outbound HTTP behavior.
  const response = await new Promise((resolve, reject) => {
    const request = http.request({
      socketPath, method: 'POST', path: '/request', signal, agent: false,
      headers: { 'content-type': 'application/json', 'content-length': body.length },
    }, resolve);
    request.on('error', reject);
    request.end(body);
  });
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) return toolError('response_too_large');
    chunks.push(chunk);
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  const result = JSON.parse(text);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Invalid response');
  if (response.statusCode !== 200) {
    return toolError(result.status === 'error' && errorReasons.has(result.reason)
      ? result.reason : 'request_failed');
  }
  return { content: [{ type: 'text', text }], structuredContent: result };
}

function createServerHandler(socketPath) {
  const shutdown = new AbortController();
  return {
    async handle(args, signal) {
      const deadline = AbortSignal.timeout(65_000);
      try {
        const signals = [shutdown.signal, deadline];
        if (signal) signals.push(signal);
        return await forward(socketPath, args, AbortSignal.any(signals));
      } catch {
        return toolError(signal?.aborted || shutdown.signal.aborted
          ? 'cancelled' : deadline.aborted ? 'timeout' : 'request_failed');
      }
    },
    close() { shutdown.abort(); },
  };
}

module.exports = { createServerHandler, serverTool, MAX_REQUEST_BYTES, MAX_TRANSPORT_BYTES, MAX_RESPONSE_BYTES };
