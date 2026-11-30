import { describe, it } from '@jest/globals';
import net from 'net';
import path from 'path';
import { spawn, ChildProcess } from 'child_process';

function supportsIpv6Loopback(): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, '::1', () => {
      probe.close(() => resolve(true));
    });
  });
}

function createTcpServer(host: string): Promise<{ server: net.Server; port: number }> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end('ok');
    });
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to acquire port'));
        return;
      }
      resolve({ server, port: address.port });
    });
  });
}

function getFreePort(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Failed to acquire free port'));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

function waitForTunnelReady(child: ChildProcess): Promise<void> {
  return new Promise((resolve, reject) => {
    const onExit = (code: number | null) => reject(new Error(`Tunnel exited before ready (code=${code})`));
    const onStdout = (chunk: Buffer) => {
      if (chunk.toString().includes('Forwarding localhost:')) {
        child.stdout?.off('data', onStdout);
        child.off('exit', onExit);
        resolve();
      }
    };
    child.on('exit', onExit);
    child.stdout?.on('data', onStdout);
  });
}

// Reads the full response from the tunnel. Resolves only with bytes the peer
// actually sent, so a tunnel that accepts TCP but never relays fails here.
function readResponse(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    let data = '';
    const timeout = setTimeout(() => {
      socket.destroy();
      reject(new Error(`Timed out reading from ${host}:${port}`));
    }, 1000);

    socket.on('data', (chunk: Buffer) => {
      data += chunk.toString();
    });
    socket.on('end', () => {
      clearTimeout(timeout);
      resolve(data);
    });
    socket.on('close', () => {
      clearTimeout(timeout);
      resolve(data);
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function readResponseWithRetry(host: string, port: number, attempts = 5): Promise<string> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await readResponse(host, port);
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw lastError;
}

describe('cli-proxy tcp tunnel', () => {
  it('relays the upstream payload on IPv4 loopback and on IPv6 loopback when available', async () => {
    const upstream = await createTcpServer('127.0.0.1');
    const tunnelPort = await getFreePort('127.0.0.1');
    const tunnelScript = path.join(process.cwd(), 'containers/cli-proxy/tcp-tunnel.js');
    const tunnel = spawn(process.execPath, [tunnelScript, String(tunnelPort), '127.0.0.1', String(upstream.port)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      await waitForTunnelReady(tunnel);
      expect(await readResponse('127.0.0.1', tunnelPort)).toBe('ok');
      if (await supportsIpv6Loopback()) {
        expect(await readResponseWithRetry('::1', tunnelPort)).toBe('ok');
      }
    } finally {
      tunnel.kill('SIGTERM');
      await Promise.all([
        new Promise((resolve) => tunnel.once('exit', resolve)),
        new Promise((resolve) => upstream.server.close(() => resolve(undefined))),
      ]);
    }
  }, 30_000);

  it('does not fabricate a response when the configured upstream is unreachable', async () => {
    const deadUpstreamPort = await getFreePort('127.0.0.1');
    const tunnelPort = await getFreePort('127.0.0.1');
    const tunnelScript = path.join(process.cwd(), 'containers/cli-proxy/tcp-tunnel.js');
    const tunnel = spawn(process.execPath, [tunnelScript, String(tunnelPort), '127.0.0.1', String(deadUpstreamPort)], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      await waitForTunnelReady(tunnel);
      expect(await readResponse('127.0.0.1', tunnelPort)).toBe('');
    } finally {
      tunnel.kill('SIGTERM');
      await new Promise((resolve) => tunnel.once('exit', resolve));
    }
  }, 30_000);
});
