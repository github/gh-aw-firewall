import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { parseSocketMountInfo } from './private-host-socket-mount-info';
import { assertAgentMountsIsolated, readPrivateDirectories } from './private-host-socket-runtime-assertions';
import type { WrapperConfig } from './types';

describe('private host socket agent mount assertions', () => {
  const [root] = parseSocketMountInfo('1 0 0:1 / / rw - overlay overlay rw,lowerdir=/unused');
  const [privateMount] = parseSocketMountInfo('2 1 8:1 /private /host/private rw - ext4 /dev/root rw');
  const roots = [{ original: '/private', resolved: '/private', identity: privateMount, ancestors: [] }];

  test.each([
    [[]],
    [[root, root]],
    [[{ ...root, superOptions: ['rw', 'lowerdir=/changed'] }]],
  ])('rejects missing, stacked, or changed container roots: %j', mounts => {
    expect(() => assertAgentMountsIsolated(roots, mounts, root)).toThrow('container root mount changed');
  });

  test.each([
    { ...privateMount, root: '/visible', propagation: ['shared:1'] },
    { ...privateMount, root: '/visible', filesystem: 'nfs' },
    { ...root, mountPoint: '/host/alias', device: '0:2' },
  ])('rejects propagating or unsupported agent mounts: %j', mount => {
    expect(() => assertAgentMountsIsolated(roots, [root, mount], root)).toThrow('unsupported or propagating');
  });

  test('checks private coordinates even when the filesystem is inspectable', () => {
    expect(() => assertAgentMountsIsolated(roots, [root, privateMount], root)).toThrow('overlaps a private directory');
    expect(() => assertAgentMountsIsolated(roots, [root, { ...privateMount, root: '/visible' }], root)).not.toThrow();
    expect(() => assertAgentMountsIsolated(roots, [root, { ...root, mountPoint: '/host/alias' }], root)).not.toThrow();
  });
});

const linuxTests = process.platform === 'linux' ? describe : describe.skip;

linuxTests('private host socket recursive link assertions', () => {
  let directory: string;
  let nested: string;
  let config: WrapperConfig;
  const mounts = parseSocketMountInfo('1 0 8:1 / / rw - ext4 /dev/root rw');

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-private-links-'));
    nested = path.join(directory, 'nested');
    fs.mkdirSync(nested);
    config = {
      workDir: directory, allowedDomains: [], agentCommand: 'true',
      logLevel: 'error', keepContainers: false, privateHostSocketDirs: [directory],
    };
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  test('rejects symlinks below nested directories, including dangling links', () => {
    fs.symlinkSync(path.join(directory, 'absent'), path.join(nested, 'alias'));
    expect(() => readPrivateDirectories(config, mounts)).toThrow('symlinks or hard-linked sockets');
  });

  test('permits ordinary hard-linked files but rejects hard-linked nested sockets', async () => {
    const file = path.join(nested, 'ordinary');
    fs.writeFileSync(file, 'ordinary file');
    fs.linkSync(file, path.join(directory, 'ordinary-alias'));
    const socketPath = path.join(nested, 'broker.sock');
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(socketPath, resolve));
    try {
      expect(() => readPrivateDirectories(config, mounts)).not.toThrow();
      fs.linkSync(socketPath, path.join(nested, 'alias.sock'));
      expect(() => readPrivateDirectories(config, mounts)).toThrow('symlinks or hard-linked sockets');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
