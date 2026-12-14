import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { baseConfig } from '../test-helpers/docker-test-fixtures.test-utils';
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
  let privateParent: string;
  let alias: string;
  let config: WrapperConfig;

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(fs.realpathSync('/var/tmp'), 'awf-mount-alias-'));
    privateParent = path.join(base, 'private parent');
    alias = path.join(base, 'alias');
    fs.mkdirSync(privateParent);
    fs.mkdirSync(alias);
    config = {
      ...baseConfig,
      workDir: path.join(base, 'work'),
      containerRuntime: 'cloud-hypervisor',
      volumeMounts: [`${alias}:/visible:ro`],
    };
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
    mountTable(privateParent);
    const root = path.join(privateParent, 'pending', 'routing');
    expect(() => assertRoutingPathsPrivate(config, root))
      .toThrow('overlaps an agent-visible path');
    config.modelRoutingBootstrap = { root } as WrapperConfig['modelRoutingBootstrap'];
    expect(() => assertRoutingStateNotExportedToGuest(config, [{ tag: 'workspace', source: alias }]))
      .toThrow('overlaps guest export "workspace"');
  });

  it('rejects bind aliases nested inside an agent-visible source or guest export', () => {
    const nestedAlias = path.join(alias, 'nested');
    fs.mkdirSync(nestedAlias);
    mountTable(privateParent, '8:1', nestedAlias);
    const root = path.join(privateParent, 'routing');
    expect(() => assertRoutingPathsPrivate(config, root)).toThrow('overlaps an agent-visible path');
    config.modelRoutingBootstrap = { root } as WrapperConfig['modelRoutingBootstrap'];
    expect(() => assertRoutingStateNotExportedToGuest(config, [{ tag: 'workspace', source: alias }]))
      .toThrow('overlaps guest export "workspace"');
  });

  it('rejects an alias of a private input file', () => {
    mountTable(privateParent);
    for (const field of ['adaptiveSummaryFile', 'subagentsFile'] as const) {
      config.modelRouting = { [field]: path.join(privateParent, 'input.json') } as WrapperConfig['modelRouting'];
      expect(() => assertRoutingPathsPrivate(config, path.join(base, 'other', 'routing')))
        .toThrow(`${field} must not be in an agent-visible path`);
    }
  });

  it.each([
    ['different roots', '/unrelated', '8:1'],
    ['different devices', 'PRIVATE_PARENT', '8:2'],
  ])('allows non-overlapping mount coordinates on %s', (_label, aliasRoot, device) => {
    mountTable(aliasRoot === 'PRIVATE_PARENT' ? privateParent : aliasRoot, device);
    expect(() => assertRoutingPathsPrivate(config, path.join(privateParent, 'routing'))).not.toThrow();
  });

  it('rejects an uninspectable mount table', () => {
    const actualFs = jest.requireActual<typeof fs>('fs');
    const readFile = actualFs.readFileSync;
    jest.spyOn(actualFs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) =>
      file === '/proc/self/mountinfo' ? 'invalid' : (readFile as (...args: unknown[]) => unknown)(file, ...args)) as typeof fs.readFileSync);
    expect(() => assertRoutingPathsPrivate(config, path.join(privateParent, 'routing')))
      .toThrow('cannot inspect host mount table');
  });

  it('rejects an existing symlink root before staging', () => {
    const root = path.join(privateParent, 'routing');
    fs.symlinkSync(alias, root);
    expect(() => assertRoutingPathsPrivate(config, root)).toThrow('must not be a symlink');
  });
});
