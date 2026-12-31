import { EventEmitter } from 'events';
import execa from 'execa';
import { promises as fs } from 'fs';
import { createDefaultDependencies, recordHasLiveResources } from './network-reservation-live';
import type { LiveNetworkResources, ReservationRecord } from './network-reservation-types';
import type { MicrovmNetworkHostTools } from './network-types';

jest.mock('execa', () => jest.fn());
jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return {
    ...actual,
    promises: {
      mkdir: jest.fn(),
      lstat: jest.fn(),
      chmod: jest.fn(),
      open: jest.fn(),
      readFile: jest.fn(),
    },
  };
});

const mockExeca = execa as unknown as jest.Mock;
const mockFs = fs as unknown as Record<string, jest.Mock>;

const tools = {
  flock: '/usr/bin/flock',
  ip: '/usr/sbin/ip',
} as unknown as MicrovmNetworkHostTools;

const record = {
  namespaceName: 'ns-1',
  hostVethName: 'veth-h1',
  namespaceVethName: 'veth-n1',
  tapName: 'tap1',
  resourceToken: 'abcdef012345',
  guestSubnet: '10.200.0.0/30',
} as unknown as ReservationRecord;

const emptyLive = (): LiveNetworkResources => ({
  namespaces: new Set(),
  interfaces: new Set(),
  routes: [],
  addresses: new Set(),
  firewallTokens: new Set(),
});

/** Builds a fake execa child that is both awaitable and streams stdout. */
function fakeLockChild(opts: { stdout?: string; exitCode?: number; stderr?: string; emitLocked?: boolean }) {
  const emitter = new EventEmitter() as EventEmitter & { stdout: EventEmitter; stdin: { end: jest.Mock } };
  emitter.stdout = new EventEmitter();
  emitter.stdin = { end: jest.fn() };
  const promise = new Promise((resolve) => {
    setImmediate(() => {
      if (opts.emitLocked !== false) emitter.stdout.emit('data', 'locked\n');
      else emitter.emit('exit', opts.exitCode ?? 0);
      resolve({ exitCode: opts.exitCode ?? 0, stderr: opts.stderr ?? '', stdout: opts.stdout ?? '' });
    });
  });
  return Object.assign(promise, {
    stdin: emitter.stdin,
    stdout: emitter.stdout,
    on: emitter.on.bind(emitter),
  });
}

function setupLockFs(rootOverrides: Partial<{ isDirectory: boolean; isSymbolicLink: boolean; uid: number; mode: number }> = {}) {
  mockFs.mkdir.mockResolvedValue(undefined);
  mockFs.lstat.mockResolvedValue({
    isDirectory: () => rootOverrides.isDirectory ?? true,
    isSymbolicLink: () => rootOverrides.isSymbolicLink ?? false,
    uid: rootOverrides.uid ?? 0,
    mode: rootOverrides.mode ?? 0o700,
  });
  mockFs.chmod.mockResolvedValue(undefined);
  mockFs.open.mockResolvedValue({ close: jest.fn().mockResolvedValue(undefined) });
}

describe('recordHasLiveResources', () => {
  it('returns false when nothing live overlaps the record', () => {
    expect(recordHasLiveResources(record, emptyLive())).toBe(false);
  });

  it.each([
    ['namespace', { namespaces: new Set(['ns-1']) }],
    ['host veth', { interfaces: new Set(['veth-h1']) }],
    ['namespace veth', { interfaces: new Set(['veth-n1']) }],
    ['tap', { interfaces: new Set(['tap1']) }],
    ['firewall token', { firewallTokens: new Set(['abcdef012345']) }],
    ['overlapping route', { routes: ['10.200.0.0/24'] }],
  ])('returns true when a live %s matches', (_label, overrides) => {
    expect(recordHasLiveResources(record, { ...emptyLive(), ...overrides })).toBe(true);
  });

  it('ignores non-overlapping routes', () => {
    expect(recordHasLiveResources(record, { ...emptyLive(), routes: ['192.168.0.0/24'] })).toBe(false);
  });
});

describe('createDefaultDependencies', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('exposes expected owner uid and inspects live resources via ip', async () => {
    const deps = createDefaultDependencies(tools, '/root/dir');
    expect(deps.expectedOwnerUid).toBe(0);
    mockExeca.mockResolvedValueOnce({ exitCode: 1, stderr: 'boom', stdout: '' });
    await expect(deps.inspectLiveResources()).rejects.toThrow('Unable to inspect live network namespaces: boom');
  });

  describe('isProcessIdentityAlive', () => {
    it('returns true when boot id and start time still match', async () => {
      mockFs.readFile.mockImplementation(async (p: string) =>
        p.includes('boot_id') ? 'boot-1\n' : `1 (bash) S 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 555 0`);
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.isProcessIdentityAlive({ bootId: 'boot-1', pid: 1, startTimeTicks: '555' })).resolves.toBe(true);
    });

    it('returns false when start time differs (pid reuse)', async () => {
      mockFs.readFile.mockImplementation(async (p: string) =>
        p.includes('boot_id') ? 'boot-1\n' : `1 (bash) S 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 999 0`);
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.isProcessIdentityAlive({ bootId: 'boot-1', pid: 1, startTimeTicks: '555' })).resolves.toBe(false);
    });

    it('returns false when the process cannot be read', async () => {
      mockFs.readFile.mockRejectedValue(new Error('ENOENT'));
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.isProcessIdentityAlive({ bootId: 'boot-1', pid: 1, startTimeTicks: '555' })).resolves.toBe(false);
    });
  });

  describe('readProcessIdentity', () => {
    it('parses start time from /proc stat, handling parens in command names', async () => {
      mockFs.readFile.mockImplementation(async (p: string) =>
        p.includes('boot_id') ? 'boot-x\n' : `42 (weird) name) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 777 0`);
      const deps = createDefaultDependencies(tools, '/root/dir');
      const identity = deps.readProcessIdentity();
      await expect(identity).resolves.toEqual({ bootId: 'boot-x', pid: process.pid, startTimeTicks: '777' });
    });

    it('throws when the stat file lacks a command terminator', async () => {
      mockFs.readFile.mockImplementation(async (p: string) =>
        p.includes('boot_id') ? 'boot-x\n' : 'garbage');
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.readProcessIdentity()).rejects.toThrow(/Invalid \/proc\/\d+\/stat/);
    });

    it('throws when start time field is missing', async () => {
      mockFs.readFile.mockImplementation(async (p: string) =>
        p.includes('boot_id') ? 'boot-x\n' : '1 (short) S 0');
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.readProcessIdentity()).rejects.toThrow(/Missing process start time/);
    });
  });

  describe('withLock', () => {
    it('rejects an unsafe root directory that is a symlink', async () => {
      setupLockFs({ isSymbolicLink: true });
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.withLock(async () => 'x')).rejects.toThrow('Unsafe microVM network reservation directory');
    });

    it('rejects a root directory not owned by root', async () => {
      setupLockFs({ uid: 1000 });
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.withLock(async () => 'x')).rejects.toThrow('Unsafe microVM network reservation directory');
    });

    it('rejects a root path that is not a directory', async () => {
      setupLockFs({ isDirectory: false });
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.withLock(async () => 'x')).rejects.toThrow('Unsafe microVM network reservation directory');
    });

    it('tightens permissions on a world-accessible root', async () => {
      setupLockFs({ mode: 0o755 });
      mockExeca.mockReturnValueOnce(fakeLockChild({ exitCode: 0 }));
      const deps = createDefaultDependencies(tools, '/root/dir');
      await deps.withLock(async () => 'ok');
      expect(mockFs.chmod).toHaveBeenCalledWith('/root/dir', 0o700);
    });

    it('runs the operation under the lock and returns its value', async () => {
      setupLockFs();
      mockExeca.mockReturnValueOnce(fakeLockChild({ exitCode: 0 }));
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.withLock(async () => 'value')).resolves.toBe('value');
    });

    it('propagates operation errors when the lock releases cleanly', async () => {
      setupLockFs();
      mockExeca.mockReturnValueOnce(fakeLockChild({ exitCode: 0 }));
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.withLock(async () => { throw new Error('op failed'); })).rejects.toThrow('op failed');
    });

    it('throws lock error when flock exits non-zero after success', async () => {
      setupLockFs();
      mockExeca.mockReturnValueOnce(fakeLockChild({ exitCode: 3, stderr: 'bad\n' }));
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.withLock(async () => 'ok')).rejects.toThrow(
        'microVM network allocation lock exited with code 3: bad',
      );
    });

    it('combines operation and lock release errors', async () => {
      setupLockFs();
      mockExeca.mockReturnValueOnce(fakeLockChild({ exitCode: 5, stderr: 'release' }));
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.withLock(async () => { throw new Error('op'); })).rejects.toThrow(
        'op; additionally, microVM network allocation lock exited with code 5: release',
      );
    });

    it('rejects when the lock process exits without acquiring the lock', async () => {
      setupLockFs();
      mockExeca.mockReturnValueOnce(fakeLockChild({ exitCode: 1, emitLocked: false }));
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.withLock(async () => 'ok')).rejects.toThrow();
    });
  });

  describe('inspectLiveResources', () => {
    const ipOutput = (args: string[]): string => {
      const joined = args.join(' ');
      if (joined.includes('netns list')) return 'ns-1 (id: 0)\n\n';
      if (joined.includes('link show')) return '1: lo: <LOOPBACK> mtu 65536\n2: eth0@if5: <UP> mtu 1500\n';
      if (joined.includes('route')) return 'default via 10.0.0.1 dev eth0\n10.200.0.0/30 dev veth\nbogus line\n';
      if (joined.includes('addr')) return '    inet 10.0.0.5/24 brd 10.0.0.255 scope global eth0\n';
      return '';
    };

    it('collects interfaces, routes, addresses, and firewall tokens across host and namespaces', async () => {
      mockExeca.mockImplementation(async (cmd: string, args: string[]) => {
        if (cmd === 'iptables') {
          return { exitCode: 0, stderr: '', stdout: '-A DOCKER-USER -j awf-microvm-abcdef012345\n' };
        }
        return { exitCode: 0, stderr: '', stdout: ipOutput(args) };
      });
      const deps = createDefaultDependencies(tools, '/root/dir');
      const live = await deps.inspectLiveResources();
      expect(live.namespaces.has('ns-1')).toBe(true);
      expect(live.interfaces.has('eth0')).toBe(true);
      expect(live.interfaces.has('lo')).toBe(true);
      expect(live.routes).toEqual(expect.arrayContaining(['10.200.0.0/30']));
      expect(live.routes).not.toContain('default');
      expect(live.addresses.has('10.0.0.5')).toBe(true);
      expect(live.firewallTokens.has('abcdef012345')).toBe(true);
    });

    it('throws when inspecting a namespace fails', async () => {
      mockExeca.mockImplementation(async (cmd: string, args: string[]) => {
        if (cmd === 'iptables') return { exitCode: 0, stderr: '', stdout: '' };
        if (args.includes('netns') && args.includes('exec')) return { exitCode: 1, stderr: '', stdout: '' };
        return { exitCode: 0, stderr: '', stdout: ipOutput(args) };
      });
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.inspectLiveResources()).rejects.toThrow('Unable to inspect live network resources in ns-1');
    });

    it('throws when iptables firewall inspection fails', async () => {
      mockExeca.mockImplementation(async (cmd: string, args: string[]) => {
        if (cmd === 'iptables') return { exitCode: 2, stderr: 'no chain', stdout: '' };
        return { exitCode: 0, stderr: '', stdout: ipOutput(args) };
      });
      const deps = createDefaultDependencies(tools, '/root/dir');
      await expect(deps.inspectLiveResources()).rejects.toThrow(
        'Unable to inspect live microVM firewall rules: no chain',
      );
    });
  });
});
