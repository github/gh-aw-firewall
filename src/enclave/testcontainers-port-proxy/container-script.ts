export const CONTAINER_PROXY_SCRIPT = `'use strict';
const fs = require('fs');
const http = require('http');
const net = require('net');

const ctlSock = '/run/tc-proxy/ctl.sock';
try { fs.unlinkSync(ctlSock); } catch {}

const bindings = new Map();
const targets = new Map();

function closeEntry(entry) {
  for (const s of entry.sockets) {
    try { s.destroy(); } catch {}
  }
  entry.sockets.clear();
  return new Promise((resolve) => entry.server.close(() => resolve()));
}

async function handleAllocate(containerId, ports) {
  const existing = bindings.get(containerId) || [];
  const results = [];
  for (const rawKey of ports) {
    const key = rawKey.includes('/') ? rawKey : rawKey + '/tcp';
    const [portStr, proto] = key.split('/');
    if (proto && proto !== 'tcp') continue;
    const containerPort = Number.parseInt(portStr, 10);
    if (!Number.isInteger(containerPort) || containerPort < 1 || containerPort > 65535) continue;
    const already = existing.find((e) => e.key === key);
    if (already) {
      results.push({ containerPortKey: key, containerPort, hostPort: already.hostPort });
      continue;
    }
    const sockets = new Set();
    const server = net.createServer((client) => {
      const targetIp = targets.get(containerId);
      if (!targetIp) { client.destroy(); return; }
      sockets.add(client);
      const upstream = net.connect({ host: targetIp, port: containerPort });
      sockets.add(upstream);
      client.pipe(upstream);
      upstream.pipe(client);
      const cleanup = () => {
        sockets.delete(client);
        sockets.delete(upstream);
        client.destroy();
        upstream.destroy();
      };
      client.on('error', cleanup);
      upstream.on('error', cleanup);
      client.on('close', cleanup);
      upstream.on('close', cleanup);
    });
    const hostPort = await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '0.0.0.0', () => {
        server.removeListener('error', reject);
        resolve(server.address().port);
      });
    });
    existing.push({ key, containerPort, hostPort, server, sockets });
    results.push({ containerPortKey: key, containerPort, hostPort });
  }
  bindings.set(containerId, existing);
  return results;
}

const ctl = http.createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200);
    res.end('ok');
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  try {
    if (req.method === 'POST' && req.url === '/allocate') {
      const allocated = await handleAllocate(body.containerId, body.ports || []);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ allocated }));
      return;
    }
    if (req.method === 'POST' && req.url === '/target') {
      targets.set(body.containerId, body.targetIp);
      res.writeHead(200);
      res.end('ok');
      return;
    }
    if (req.method === 'POST' && req.url === '/release') {
      targets.delete(body.containerId);
      const entries = bindings.get(body.containerId) || [];
      bindings.delete(body.containerId);
      await Promise.all(entries.map(closeEntry));
      res.writeHead(200);
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
  }
});

ctl.listen(ctlSock, () => {
  try { fs.chmodSync(ctlSock, 0o666); } catch {}
});
process.on('SIGTERM', () => process.exit(0));
`;
