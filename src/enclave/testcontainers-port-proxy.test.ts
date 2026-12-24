import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import { ContainerTestcontainersPortProxy, TestcontainersPortProxy } from './testcontainers-port-proxy';

it('reuses normalized host bindings and restores capacity on release', async () => {
  const proxy = new TestcontainersPortProxy('127.0.0.1', 1);
  try {
    const [port] = await proxy.allocate('a', ['80', '53/udp', '65536']);
    expect(await proxy.allocate('a', ['80/tcp'])).toEqual([port]);
    expect(proxy.getDockerPortMap('a')).toEqual({
      '80/tcp': [{ HostIp: '127.0.0.1', HostPort: String(port.hostPort) }],
    });
    await expect(proxy.allocate('b', ['80'])).rejects.toThrow('Testcontainers port limit (1) exceeded');
    await proxy.releaseContainer('a');
    expect(proxy.getDockerPortMap('a')).toEqual({});
    expect(await proxy.allocate('b', ['80'])).toHaveLength(1);
  } finally {
    await proxy.close();
  }
});

it('counts unique container bindings and checks the limit before contacting the proxy', async () => {
  const controlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-proxy-'));
  const proxy = new ContainerTestcontainersPortProxy({
    target: { endpoint: 'unix:///var/run/docker.sock' },
    runId: 'test', networkName: 'test', controlDir, proxyImage: 'test', maxPorts: 1,
  });
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    requests.push(`${req.method} ${req.url}`);
    res.end(JSON.stringify({ allocated: [{ containerPortKey: '80/tcp', containerPort: 80, hostPort: 1234 }] }));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path.join(controlDir, 'ctl.sock'), resolve);
    });
    await proxy.allocate('a', ['80']);
    await proxy.allocate('a', ['80/tcp', '53/udp']);
    expect(proxy.getDockerPortMap('a')['80/tcp']).toEqual([{ HostIp: proxy.hostIp, HostPort: '1234' }]);
    await expect(proxy.allocate('b', ['80'])).rejects.toThrow('Testcontainers port limit (1) exceeded');
    await proxy.releaseContainer('a');
    await proxy.allocate('b', ['80']);
    expect(requests).toEqual(['POST /allocate', 'POST /allocate', 'POST /release', 'POST /allocate']);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(controlDir, { recursive: true, force: true });
  }
});
