'use strict';

const http = require('node:http');

const MAX_REQUEST_BYTES = 512 * 1024;

function createHttpServer(dispatchAction) {
  return http.createServer({ requestTimeout: 10_000 }, async (req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
      res.writeHead(204).end();
      return;
    }
    if (req.method !== 'POST' || req.url !== '/action') {
      res.writeHead(404).end();
      return;
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) {
          res.writeHead(413, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ status: 'error', error: 'Request payload too large' }));
          return;
        }
        chunks.push(chunk);
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const result = await dispatchAction(parsed);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Browser runner error';
      res.writeHead(400, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ status: 'error', error: message }));
    }
  });
}

module.exports = { createHttpServer };
