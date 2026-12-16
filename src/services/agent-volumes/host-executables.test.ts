import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hostExecutableRoots, protectHostExecutables } from './host-executables';
import { identityLocalSourceResolver } from './mount-topology';
import { logger } from '../../logger';

describe('host executable mount protection', () => {
  let root: string;
  const childProcess = jest.requireActual<typeof import('child_process')>('child_process');
  const protect = (volumes: string[], paths: string[]) =>
    protectHostExecutables(volumes, paths, identityLocalSourceResolver);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-host-executables-'));
    for (const dir of ['.local/bin', '.local/lib/awf', '.cargo/bin', '.cargo/registry', '.cache']) {
      fs.mkdirSync(path.join(root, dir), { recursive: true });
    }
    fs.writeFileSync(path.join(root, '.local/bin/awf'), 'wrapper');
    fs.writeFileSync(path.join(root, '.local/lib/awf/awf-bundle.js'), 'bundle');
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('protects wrapper, bundle and interpreter lookup while retaining unrelated writable caches', () => {
    const volumes = ['.local/bin', '.local/lib', '.cargo', '.cache']
      .map(dir => `${root}/${dir}:/host/home/runner/${dir}:rw`);
    const result = protect(volumes, [
      `${root}/.local/bin`, `${root}/.local/lib/awf`, `${root}/.cargo/bin`,
    ]);
    expect(result).toEqual([
      `${root}/.local/bin:/host/home/runner/.local/bin:ro`,
      `${root}/.local/lib:/host/home/runner/.local/lib:rw`,
      `${root}/.cargo:/host/home/runner/.cargo:rw`,
      `${root}/.cache:/host/home/runner/.cache:rw`,
      `${root}/.local/lib/awf:/host/home/runner/.local/lib/awf:ro`,
      `${root}/.cargo/bin:/host/home/runner/.cargo/bin:ro`,
    ]);
  });

  it('protects parent, descendant, direct-file and symlink aliases regardless of guest destination', () => {
    const alias = `${root}/alias`;
    fs.symlinkSync(`${root}/.local/lib/awf`, alias);
    const result = protect([
      `${root}:/alias:rw`,
      `${root}/.local/lib:/libraries:rw`,
      `${alias}:/symlink:rw`,
      `${alias}/awf-bundle.js:/bundle:rw`,
    ], [`${root}/.local/lib/awf`]);
    expect(result).toEqual([
      `${root}:/alias:rw`,
      `${root}/.local/lib:/libraries:rw`,
      `${alias}:/symlink:ro`,
      `${alias}/awf-bundle.js:/bundle:ro`,
      `${root}/.local:/alias/.local:ro`,
      `${root}/.local/lib/awf:/libraries/awf:ro`,
    ]);
  });

  it('does not allow nested custom mounts or write-policy overlays to restore host install writes', () => {
    const result = protect([
      `${root}/.local/lib:/libraries:rw`,
      `${root}/.local/lib/awf:/libraries/awf:rw`,
      `${root}/.local/lib/awf/awf-bundle.js:/libraries/awf/awf-bundle.js:rw`,
    ], [`${root}/.local/lib/awf`]);
    expect(result).toContain(`${root}/.local/lib/awf:/libraries/awf:ro`);
    expect(result).toContain(
      `${root}/.local/lib/awf/awf-bundle.js:/libraries/awf/awf-bundle.js:ro`,
    );
    expect(result.filter(spec => spec.split(':')[1] === '/libraries/awf')).toHaveLength(1);
  });

  it('preserves session-state masks nested at a protective overlay target', () => {
    const sessions = `${root}/.copilot/session-state`;
    const isolated = `${root}/per-run`;
    fs.mkdirSync(`${sessions}/bin`, { recursive: true });
    fs.mkdirSync(isolated);
    const result = protect([
      `${root}/.copilot:/host/home/runner/.copilot:rw`,
      `${isolated}:/host/home/runner/.copilot/session-state:rw`,
    ], [`${sessions}/bin`]);
    expect(result).toContain(`${isolated}:/host/home/runner/.copilot/session-state:rw`);
    expect(result).not.toContain(`${sessions}:/host/home/runner/.copilot/session-state:ro`);
  });

  it('retains deeper credential masks beneath a new read-only parent overlay', () => {
    fs.mkdirSync(`${root}/.config/tool/bin`, { recursive: true });
    const mask = '/dev/null:/alias/.config/tool/credentials.json:ro';
    const result = protect([`${root}:/alias:rw`, mask], [`${root}/.config/tool/bin`]);
    expect(result).toContain(mask);
    expect(result).toContain(`${root}/.config:/alias/.config:ro`);
  });

  it('protects hardlinked bundles in writable caches', () => {
    const bundle = `${root}/.local/lib/awf/awf-bundle.js`;
    const alias = `${root}/.cache/alias.js`;
    fs.linkSync(bundle, alias);
    expect(protect([`${root}/.cache:/cache:rw`, `${alias}:/direct:rw`], [bundle])).toEqual([
      `${root}/.cache:/cache:rw`,
      `${alias}:/direct:ro`,
      `${alias}:/cache/alias.js:ro`,
    ]);
  });

  it('warns and fails closed when the bind source is missing', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect(protect([`${root}/absent:/cache:rw`], [`${root}/absent/missing/bin`])).toEqual([
        `${root}/absent:/cache:ro`,
      ]);
      expect(fs.existsSync(`${root}/absent`)).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${root}/absent/missing/bin`));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`${root}/absent:/cache`));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('sibling tool data'));
    } finally {
      warn.mockRestore();
    }
  });

  it('prevents planting absent install or PATH children and replacing symlink launchers', () => {
    expect(protect([`${root}/.cache:/cache:rw`], [`${root}/.cache/bin`])).toEqual([
      `${root}/.cache:/cache:ro`,
    ]);
    fs.symlinkSync('../lib/awf/awf-bundle.js', `${root}/.local/bin/other-awf`);
    expect(protect([`${root}/.local/bin:/bin:rw`], [`${root}/.local/bin/other-awf`])).toEqual([
      `${root}/.local/bin:/bin:ro`,
    ]);
  });

  it('protects custom install prefixes as well as both home directories', () => {
    const roots = hostExecutableRoots(['/runner/home', '/job/home'], '/custom/lib/awf');
    expect(roots).toEqual(expect.arrayContaining([
      '/runner/home/.local/bin', '/runner/home/.local/lib/awf',
      '/job/home/.local/bin', '/job/home/.local/lib/awf',
      '/custom/lib/awf', '/custom/bin', process.execPath,
    ]));
  });

  it('protects the real bundle behind a launcher symlink outside the install-prefix heuristic', () => {
    const install = `${root}/.local/share/custom`;
    const bundle = `${install}/awf-bundle.js`;
    fs.mkdirSync(install, { recursive: true });
    fs.writeFileSync(bundle, 'bundle');
    const launcher = `${root}/.local/bin/awf`;
    fs.unlinkSync(launcher);
    fs.symlinkSync(bundle, launcher);
    const argv = jest.replaceProperty(process, 'argv', [process.execPath, launcher]);
    try {
      const result = protect([
        `${root}/.local/bin:/bin:rw`,
        `${root}/.local/share:/share:rw`,
      ], hostExecutableRoots([root], `${root}/.local`));
      expect(result).toContain(`${root}/.local/bin:/bin:ro`);
      expect(result).toContain(`${install}:/share/custom:ro`);
    } finally {
      argv.restore();
    }
  });

  it.each([true, false])('protects missing PATH directories through symlink ancestors (target exists=%s)', (exists) => {
    const workspace = `${root}/workspace`;
    fs.mkdirSync(exists ? `${workspace}/tools` : workspace, { recursive: true });
    fs.symlinkSync(`${workspace}/tools`, `${root}/.cache/tools`);
    const result = protect([
      `${root}/.cache:/cache:rw`,
      `${workspace}:/workspace:rw`,
    ], [`${root}/.cache/tools/bin`]);
    expect(result).toContain(`${root}/.cache:/cache:ro`);
    const narrow = exists || process.platform === 'linux';
    expect(result).toContain(`${workspace}:/workspace:${narrow ? 'rw' : 'ro'}`);
    if (narrow) expect(result).toContain(`${workspace}/tools:/workspace/tools:ro`);
  });

  it('fails closed without creating directories when reservation fails', () => {
    const mkdir = jest.spyOn(childProcess, 'execFileSync').mockImplementation(() => {
      throw new Error('permission denied');
    });
    expect(protect([`${root}:/home:rw`], [`${root}/.docker/cli-plugins`])).toEqual([
      `${root}:/home:ro`,
    ]);
    if (process.platform === 'linux') expect(mkdir).toHaveBeenCalled();
    expect(fs.existsSync(`${root}/.docker`)).toBe(false);
  });

  it('does not leave root-owned reservations in a group-writable sudo workspace', () => {
    fs.chmodSync(root, 0o770);
    jest.spyOn(process, 'getuid').mockReturnValue(0);
    jest.replaceProperty(process, 'env', { ...process.env, SUDO_UID: '1001', SUDO_GID: '1001' });
    const stat = fs.statSync(root);
    jest.spyOn(jest.requireActual<typeof fs>('fs'), 'fstatSync').mockReturnValue(Object.assign(stat, { uid: 0 }));
    const mkdir = jest.spyOn(childProcess, 'execFileSync');
    expect(protect([`${root}:/workspace:rw`], [`${root}/.docker/cli-plugins`])).toEqual([
      `${root}:/workspace:ro`,
    ]);
    expect(mkdir).not.toHaveBeenCalled();
    expect(fs.existsSync(`${root}/.docker`)).toBe(false);
  });

  it('uses runner provenance for translated daemon paths and fails closed if it is unavailable', () => {
    expect(protectHostExecutables(
      ['/daemon/tools:/tools:rw'],
      [`${root}/.local/bin`],
      () => `${root}/.local/bin`,
    )).toEqual(['/daemon/tools:/tools:ro']);
    expect(() => protectHostExecutables(
      ['/daemon/tools:/tools:rw'], [`${root}/.local/bin`], () => undefined,
    )).toThrow('Cannot safely protect host executables');
  });
});
