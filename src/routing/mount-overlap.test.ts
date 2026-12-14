import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { WrapperConfig } from '../types';
import { assertRoutingPathsPrivate, assertRoutingStateNotExportedToGuest, normalizeForOverlap, pathsOverlap } from './mount-overlap';

it('resolves a symlinked ancestor before comparing paths that do not exist yet', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-overlap-'));
  try {
    const target = path.join(root, 'target');
    const alias = path.join(root, 'alias');
    fs.mkdirSync(target);
    fs.symlinkSync(target, alias, 'dir');

    const candidate = normalizeForOverlap(path.join(alias, 'pending', 'input'));
    expect(pathsOverlap(candidate, normalizeForOverlap(path.join(target, 'pending')))).toBe(true);
    expect(pathsOverlap(candidate, normalizeForOverlap(path.join(target, 'other')))).toBe(false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('routing mount aliases', () => {
  let base: string;
  let home: string;
  let alias: string;
  let config: WrapperConfig;

  beforeEach(() => {
    base = fs.mkdtempSync('/var/tmp/awf-mount-alias-');
    home = path.join(base, 'private home');
    alias = path.join(base, 'alias');
    fs.mkdirSync(home);
    fs.mkdirSync(alias);
    config = {
      workDir: path.join(base, 'work'),
      homeDir: home,
      containerRuntime: 'cloud-hypervisor',
      volumeMounts: [`${alias}:/visible:ro`],
    } as WrapperConfig;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(base, { recursive: true, force: true });
  });

  function mountTable(aliasRoot: string, aliasDevice = '8:1', aliasMount = alias): void {
    const escape = (value: string) => value.replace(/ /g, '\\040');
    const table = [
      '1 0 8:1 / / rw - ext4 /dev/root rw',
      `2 1 ${aliasDevice} ${escape(aliasRoot)} ${escape(aliasMount)} rw - ext4 /dev/root rw`,
    ].join('\n');
    const actualFs = jest.requireActual<typeof fs>('fs');
    const readFile = actualFs.readFileSync;
    jest.spyOn(actualFs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) =>
      file === '/proc/self/mountinfo' ? table : (readFile as (...args: unknown[]) => unknown)(file, ...args)) as typeof fs.readFileSync);
  }

  it('rejects a bind alias of the parent of an as-yet nonexistent routing root', () => {
    mountTable(home);
    const root = path.join(home, 'pending', 'routing');
    expect(() => assertRoutingPathsPrivate(config, root))
      .toThrow('overlaps an agent-visible path');
    config.modelRoutingBootstrap = { root } as WrapperConfig['modelRoutingBootstrap'];
    expect(() => assertRoutingStateNotExportedToGuest(config, [{ tag: 'workspace', source: alias }]))
      .toThrow('overlaps guest export "workspace"');
  });

  it('rejects bind aliases nested inside an agent-visible source or guest export', () => {
    const nestedAlias = path.join(alias, 'nested');
    fs.mkdirSync(nestedAlias);
    mountTable(home, '8:1', nestedAlias);
    const root = path.join(home, 'routing');
    expect(() => assertRoutingPathsPrivate(config, root)).toThrow('overlaps an agent-visible path');
    config.modelRoutingBootstrap = { root } as WrapperConfig['modelRoutingBootstrap'];
    expect(() => assertRoutingStateNotExportedToGuest(config, [{ tag: 'workspace', source: alias }]))
      .toThrow('overlaps guest export "workspace"');
  });

  it('rejects an alias of a private input file', () => {
    mountTable(home);
    for (const field of ['adaptiveSummaryFile', 'subagentsFile'] as const) {
      config.modelRouting = { [field]: path.join(home, 'input.json') } as WrapperConfig['modelRouting'];
      expect(() => assertRoutingPathsPrivate(config, path.join(base, 'other', 'routing')))
        .toThrow(`${field} must not be in an agent-visible path`);
    }
  });

  it.each([
    ['different roots', '/unrelated', '8:1'],
    ['different devices', 'HOME', '8:2'],
  ])('allows non-overlapping mount coordinates on %s', (_label, aliasRoot, device) => {
    mountTable(aliasRoot === 'HOME' ? home : aliasRoot, device);
    expect(() => assertRoutingPathsPrivate(config, path.join(home, 'routing'))).not.toThrow();
  });

  it('rejects an uninspectable mount table', () => {
    const actualFs = jest.requireActual<typeof fs>('fs');
    const readFile = actualFs.readFileSync;
    jest.spyOn(actualFs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) =>
      file === '/proc/self/mountinfo' ? 'invalid' : (readFile as (...args: unknown[]) => unknown)(file, ...args)) as typeof fs.readFileSync);
    expect(() => assertRoutingPathsPrivate(config, path.join(home, 'routing')))
      .toThrow('cannot inspect host mount table');
  });

  it('rejects an existing symlink root before staging', () => {
    const root = path.join(home, 'routing');
    fs.symlinkSync(alias, root);
    expect(() => assertRoutingPathsPrivate(config, root)).toThrow('must not be a symlink');
  });
});
