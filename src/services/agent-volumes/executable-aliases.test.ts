import * as fs from 'fs';
import { useTempDir } from '../../test-helpers/docker-test-fixtures.test-utils';
import * as path from 'path';
import { executableAliases } from './executable-aliases';
import { parseSocketMountInfo } from '../../private-host-socket-mount-info';

describe('host executable filesystem aliases', () => {
  const { getDir } = useTempDir('awf-executable-alias-', null);
  let directory: string;

  beforeEach(() => {
    directory = getDir();
  });

  it('finds bind aliases and nested mounts of protected directories', () => {
    const mounts = parseSocketMountInfo([
      '1 0 8:1 / / rw - ext4 /dev/root rw',
      `2 1 8:1 /installed/awf ${directory}/alias rw - ext4 /dev/root rw`,
      `3 1 8:1 /installed ${directory}/cache/nested rw - ext4 /dev/root rw`,
    ].join('\n'));
    expect(executableAliases([directory], ['/installed/awf'], mounts)).toEqual([
      `${directory}/alias`, `${directory}/cache/nested/awf`,
    ]);
  });

  it('includes filesystems mounted beneath a protected runtime', () => {
    const mounts = parseSocketMountInfo([
      '1 0 8:1 / / rw - ext4 /dev/root rw',
      '2 1 8:2 /dependencies /installed/awf/node_modules rw - ext4 /dev/other rw',
      `3 1 8:2 /dependencies ${directory}/cache rw - ext4 /dev/other rw`,
    ].join('\n'));
    expect(executableAliases([directory], ['/installed/awf'], mounts)).toEqual([`${directory}/cache`]);
  });

  it('protects aliases of duplicate WSL2 driver mounts beneath /usr/lib', () => {
    const mounts = parseSocketMountInfo([
      '64 0 8:1 / / rw - ext4 /dev/root rw',
      '60 64 0:36 / /usr/lib/wsl/drivers ro,nosuid,nodev,noatime - 9p drivers ro',
      '10099 60 0:36 / /usr/lib/wsl/drivers ro,nosuid,nodev,noatime - 9p drivers ro',
      `10100 64 0:36 / ${directory}/alias rw - 9p drivers ro`,
    ].join('\n'));
    expect(executableAliases([directory], ['/usr/lib'], mounts)).toEqual([`${directory}/alias`]);
  });

  it.each([
    ['8:2', '/installed'],
    ['8:1', '/cache'],
  ])('fails closed when stacked mount %s:%s changes filesystem identity', (device, root) => {
    const mounts = parseSocketMountInfo([
      '1 0 8:1 / / rw - ext4 /dev/root rw',
      `2 1 8:1 /installed ${directory} rw - ext4 /dev/root rw`,
      `3 2 ${device} ${root} ${directory} rw - ext4 /dev/root rw`,
    ].join('\n'));
    expect(() => executableAliases([directory], ['/installed/awf'], mounts))
      .toThrow('Cannot safely protect host executables through stacked mounts');
  });

  it('fails closed if a nested mount reintroduces an ancestor directory', () => {
    const protectedRoot = path.join(directory, 'protected');
    const writableRoot = path.join(directory, 'writable');
    const loop = path.join(protectedRoot, 'loop');
    fs.mkdirSync(loop, { recursive: true });
    fs.mkdirSync(writableRoot);
    const candidate = path.join(writableRoot, 'candidate');
    fs.writeFileSync(candidate, 'candidate');
    fs.linkSync(candidate, path.join(writableRoot, 'candidate-link'));
    const originalLstatSync = fs.lstatSync;
    const stat = originalLstatSync(protectedRoot, { bigint: true });
    const lstat = jest.spyOn(jest.requireActual<typeof fs>('fs'), 'lstatSync')
      .mockImplementation(((target: fs.PathLike) => {
        if (target === protectedRoot || target === loop) return stat;
        return originalLstatSync(target, { bigint: true });
      }) as typeof fs.lstatSync);
    try {
      expect(() => executableAliases([writableRoot], [protectedRoot], []))
        .toThrow('Cannot safely protect host executables through recursive mount');
    } finally {
      lstat.mockRestore();
    }
  });

  it('distinguishes inode values above the safe integer range', () => {
    const protectedRoot = path.join(directory, 'protected');
    const writableRoot = path.join(directory, 'writable');
    fs.mkdirSync(protectedRoot);
    fs.mkdirSync(writableRoot);
    const protectedFile = path.join(protectedRoot, 'bundle.js');
    const writableFile = path.join(writableRoot, 'alias.js');
    fs.writeFileSync(protectedFile, 'protected');
    fs.writeFileSync(writableFile, 'writable');
    const originalLstatSync = fs.lstatSync;
    const lstat = jest.spyOn(jest.requireActual<typeof fs>('fs'), 'lstatSync')
      .mockImplementation(((target: fs.PathLike) => {
        const stat = originalLstatSync(target, { bigint: true });
        if (target !== protectedFile && target !== writableFile) return stat;
        return Object.assign(Object.create(stat), {
          ino: target === protectedFile ? 1152921500312520922n : 1152921500312520926n,
          nlink: 2n,
        });
      }) as typeof fs.lstatSync);
    try {
      expect(executableAliases([writableRoot], [protectedRoot], [])).toEqual([]);
      expect(lstat).toHaveBeenCalledWith(writableFile, { bigint: true });
      expect(lstat).toHaveBeenCalledWith(protectedFile, { bigint: true });
    } finally {
      lstat.mockRestore();
    }
  });

  it('skips protected-tree traversal when writable files have no hardlink candidates', () => {
    const protectedRoot = path.join(directory, 'protected');
    const writableRoot = path.join(directory, 'writable');
    fs.mkdirSync(protectedRoot);
    fs.mkdirSync(writableRoot);
    fs.writeFileSync(path.join(writableRoot, 'file'), 'writable');
    const readdirSpy = jest.spyOn(jest.requireActual<typeof fs>('fs'), 'readdirSync');
    try {
      expect(executableAliases([writableRoot], [protectedRoot], [])).toEqual([]);
      expect(readdirSpy).not.toHaveBeenCalledWith(protectedRoot);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it.each([true, false])('skips snapshot roots only when packaged (pkg=%s)', packaged => {
    const snapshot = '/snapshot/gh-aw-firewall/dist';
    const bundle = path.join(directory, 'bundle.js');
    const cache = path.join(directory, 'cache');
    fs.mkdirSync(cache);
    fs.writeFileSync(bundle, 'bundle');
    fs.linkSync(bundle, path.join(cache, 'alias.js'));

    const lstat = jest.spyOn(jest.requireActual<typeof fs>('fs'), 'lstatSync');
    if (packaged) Object.defineProperty(process, 'pkg', { value: {}, configurable: true });
    try {
      expect(executableAliases([cache], [snapshot, bundle], [])).toEqual([path.join(cache, 'alias.js')]);
      expect(lstat.mock.calls.some(([target]) => target === snapshot)).toBe(!packaged);
    } finally {
      if (packaged) Reflect.deleteProperty(process, 'pkg');
      lstat.mockRestore();
    }
  });

  it('finds hardlinked bundle files but leaves unrelated hardlinks writable', () => {
    const runtime = path.join(directory, 'runtime');
    const cache = path.join(directory, 'cache');
    fs.mkdirSync(runtime);
    fs.mkdirSync(cache);
    fs.writeFileSync(path.join(runtime, 'bundle.js'), 'bundle');
    fs.linkSync(path.join(runtime, 'bundle.js'), path.join(cache, 'alias.js'));
    fs.writeFileSync(path.join(cache, 'data'), 'data');
    fs.linkSync(path.join(cache, 'data'), path.join(cache, 'other-data'));
    expect(executableAliases([cache], [runtime], [])).toEqual([path.join(cache, 'alias.js')]);
  });

  it('still finds hard links when a writable directory disappears during traversal', () => {
    const runtime = path.join(directory, 'runtime');
    const writable = path.join(directory, 'writable');
    const disappearing = path.join(writable, 'temporary');
    const bundle = path.join(runtime, 'bundle.js');
    const alias = path.join(writable, 'alias.js');
    fs.mkdirSync(runtime);
    fs.mkdirSync(disappearing, { recursive: true });
    fs.writeFileSync(bundle, 'bundle');
    fs.linkSync(bundle, alias);

    const originalReaddirSync = fs.readdirSync;
    const readdirSpy = jest.spyOn(jest.requireActual<typeof fs>('fs'), 'readdirSync')
      .mockImplementation((root, ...args) => {
        if (root === disappearing) fs.rmdirSync(disappearing);
        return originalReaddirSync(root, ...args);
      });
    try {
      expect(executableAliases([writable], [runtime], [])).toEqual([alias]);
      expect(readdirSpy).toHaveBeenCalledWith(disappearing);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it('continues past protected directories that cannot be read', () => {
    const inaccessible = path.join(directory, 'inaccessible');
    const runtime = path.join(directory, 'runtime');
    const cache = path.join(directory, 'cache');
    fs.mkdirSync(inaccessible);
    fs.mkdirSync(runtime);
    fs.mkdirSync(cache);
    fs.writeFileSync(path.join(runtime, 'bundle.js'), 'bundle');
    fs.linkSync(path.join(runtime, 'bundle.js'), path.join(cache, 'alias.js'));

    const originalReaddirSync = fs.readdirSync;
    const readdirSpy = jest.spyOn(jest.requireActual<typeof fs>('fs'), 'readdirSync')
      .mockImplementation((root, ...args) => {
        if (root === inaccessible) {
          throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
        }
        return originalReaddirSync(root, ...args);
      });
    try {
      expect(executableAliases([cache], [inaccessible, runtime], [])).toEqual([
        path.join(cache, 'alias.js'),
      ]);
    } finally {
      readdirSpy.mockRestore();
    }
  });

  it.each(['EACCES', 'EPERM'])('continues past directories rejected with %s', code => {
    const inaccessible = path.join(directory, 'inaccessible');
    const writable = path.join(directory, 'writable');
    fs.mkdirSync(inaccessible);
    fs.mkdirSync(writable);
    const candidate = path.join(writable, 'candidate');
    fs.writeFileSync(candidate, 'candidate');
    fs.linkSync(candidate, path.join(writable, 'candidate-link'));
    const originalReaddirSync = fs.readdirSync;
    const readdirSpy = jest.spyOn(jest.requireActual<typeof fs>('fs'), 'readdirSync')
      .mockImplementation((root, ...args) => {
        if (root === inaccessible) {
          throw Object.assign(new Error('permission denied'), { code });
        }
        return originalReaddirSync(root, ...args);
      });
    try {
      expect(executableAliases([writable], [inaccessible], [])).toEqual([]);
      expect(readdirSpy).toHaveBeenCalledWith(inaccessible);
    } finally {
      readdirSpy.mockRestore();
    }
  });
});
