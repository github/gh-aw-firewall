import * as fs from 'fs';
import * as path from 'path';
import {
  hostExecutableRoots,
  protectHostExecutables,
  resolveExecutablePathEntry,
} from './host-executables';
import { identityLocalSourceResolver } from './mount-topology';

describe('host executable root discovery', () => {
  let root: string;
  let home: string;
  let project: string;
  let savedEnv: NodeJS.ProcessEnv;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

  const file = (relative: string, content = ''): string => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    return target;
  };
  const link = (target: string, relative: string): string => {
    const destination = path.join(root, relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.symlinkSync(target, destination);
    return destination;
  };
  const discover = () => hostExecutableRoots([home], project);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(process.cwd(), '.awf-root-test-'));
    home = path.join(root, 'home');
    project = path.join(root, 'checkout');
    file('checkout/package.json', '{}');
    fs.mkdirSync(path.join(project, 'dist'));
    fs.mkdirSync(path.join(project, 'node_modules'));
    fs.mkdirSync(path.join(project, 'containers'));
    fs.mkdirSync(home);
    savedEnv = { ...process.env };
    delete process.env.DOCKER_CONFIG;
    delete process.env.AWF_LAUNCHER_PATH;
    delete process.env.GITHUB_PATH;
    process.env.PATH = '/usr/bin:/bin';
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', originalPlatform);
    process.env = savedEnv;
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('protects checkout runtime artifacts without marking the checkout or /opt as executable roots', () => {
    const roots = discover();
    expect(roots).toEqual(expect.arrayContaining([
      `${project}/dist`, `${project}/node_modules`, `${project}/package.json`, `${project}/containers`,
    ]));
    expect(roots).not.toContain(project);
    expect(roots).not.toContain('/opt');
    const volumes = protectHostExecutables(
      [`${project}:/workspace:rw`], roots, identityLocalSourceResolver,
    );
    expect(volumes).toEqual(expect.arrayContaining([
      `${project}:/workspace:rw`,
      `${project}/dist:/workspace/dist:ro`,
      `${project}/node_modules:/workspace/node_modules:ro`,
      `${project}/package.json:/workspace/package.json:ro`,
      `${project}/containers:/workspace/containers:ro`,
    ]));
  });

  it.each([...new Set<NodeJS.Platform>([process.platform, 'darwin'])])('protects a fresh HOME through DinD on %s', platform => {
    Object.defineProperty(process, 'platform', { value: platform });
    const volumes = protectHostExecutables(
      ['/daemon/home:/host/home:rw'], discover(), () => home,
    );
    if (platform !== 'linux') {
      expect(volumes).toContain('/daemon/home:/host/home:ro');
      expect(fs.readdirSync(home)).toEqual([]);
      return;
    }
    expect(volumes).toEqual(expect.arrayContaining([
      '/daemon/home:/host/home:rw',
      '/daemon/home/.docker:/host/home/.docker:ro',
      '/daemon/home/.local:/host/home/.local:ro',
    ]));
    expect(fs.readdirSync(`${home}/.docker`)).toEqual([]);
    expect(fs.readdirSync(`${home}/.local`)).toEqual([]);
    for (const child of ['.docker', '.local']) {
      const stat = fs.statSync(path.join(home, child));
      expect(stat.uid).toBe(fs.statSync(home).uid);
      expect(stat.mode & 0o777).toBe(0o700);
    }
  });

  it('protects an explicit shell launcher outside the entrypoint and PATH directories', () => {
    const launcher = file('custom-launchers/firewall', '#!/bin/sh\n');
    process.env.AWF_LAUNCHER_PATH = launcher;
    expect(discover()).toContain(launcher);
  });

  it('resolves tilde-prefixed executable path entries from the host home', () => {
    process.env.HOME = home;
    expect(resolveExecutablePathEntry('~/.dotnet/tools')).toBe(path.join(home, '.dotnet/tools'));
    expect(resolveExecutablePathEntry('~')).toBe(home);
  });

  it('resolves a dangling relative symlink from its canonical parent directory', () => {
    fs.mkdirSync(path.join(root, 'actual', 'bin'), { recursive: true });
    link('actual/bin', 'alias-bin');
    link('../missing/tool', 'actual/bin/awf');
    process.env.AWF_LAUNCHER_PATH = path.join(root, 'alias-bin/awf');
    const roots = discover();
    expect(roots).toContain(path.join(root, 'actual/missing/tool'));
    expect(roots).not.toContain(path.join(root, 'missing/tool'));
    expect(roots).toContain(path.join(root, 'actual/bin/awf'));
    expect(roots).toContain(path.join(root, 'alias-bin'));
  });

  it('resolves intermediate target symlinks before parent traversal', () => {
    fs.mkdirSync(path.join(root, 'external', 'nested'), { recursive: true });
    link('../external/nested', 'launchers/intermediate');
    const launcher = link('intermediate/../missing-tool', 'launchers/awf');
    process.env.AWF_LAUNCHER_PATH = launcher;
    expect(discover()).toContain(path.join(root, 'external/missing-tool'));
  });

  it('includes effective Docker config and extra plugin directories, even absent defaults', () => {
    const plugins = path.join(root, 'extra-plugins');
    const config = file('docker/config.json', JSON.stringify({ cliPluginsExtraDirs: [plugins] }));
    process.env.DOCKER_CONFIG = path.dirname(config);
    expect(discover()).toEqual(expect.arrayContaining([
      config, plugins, `${home}/.docker/config.json`, `${home}/.docker/cli-plugins`,
      `${root}/docker/cli-plugins`,
      '/usr/local/lib/docker/cli-plugins', '/usr/local/libexec/docker/cli-plugins',
      '/usr/lib/docker/cli-plugins', '/usr/libexec/docker/cli-plugins',
    ]));
  });

  it('protects the Docker default for the actual host HOME when it differs from mounted user homes', () => {
    process.env.HOME = path.join(root, 'host-home');
    const plugins = path.join(root, 'host-extra-plugins');
    const config = file('host-home/.docker/config.json', JSON.stringify({ cliPluginsExtraDirs: [plugins] }));
    const target = file('host-plugin-target/buildx');
    link(target, 'host-home/.docker/cli-plugins/docker-buildx');
    expect(discover()).toEqual(expect.arrayContaining([
      config, plugins, `${root}/host-home/.docker/cli-plugins`, target,
    ]));
  });

  it.each(['home', 'config', 'extra', 'path'])('protects symlink hops in %s executable discovery', source => {
    const target = file('external/tool');
    const intermediate = link(target, 'redirects/tool');
    if (source === 'home') link(intermediate, 'home/.docker/cli-plugins/docker-buildx');
    if (source === 'config') {
      link(intermediate, 'docker/cli-plugins/docker-compose');
      process.env.DOCKER_CONFIG = path.join(root, 'docker');
    }
    if (source === 'extra') {
      file('home/.docker/config.json', JSON.stringify({ cliPluginsExtraDirs: [`${root}/extra-plugins`] }));
      link(intermediate, 'extra-plugins/docker-buildx');
    }
    if (source === 'path') {
      link(intermediate, 'path-tools/tool');
      process.env.PATH = `${root}/path-tools`;
    }
    expect(discover()).toEqual(expect.arrayContaining([target, intermediate]));
  });

  it('recursively protects external linked runtime dependencies and every intermediate hop', () => {
    const dependency = file('packages/lib/index.js');
    const nestedTarget = file('other-packages/nested/index.js');
    link(path.dirname(nestedTarget), 'packages/lib/node_modules/nested');
    const intermediate = link(path.dirname(dependency), 'dependency-links/lib');
    link(intermediate, 'checkout/node_modules/lib');
    const roots = discover();
    expect(roots).toEqual(expect.arrayContaining([
      intermediate, path.dirname(dependency), path.dirname(nestedTarget),
      `${root}/packages/lib/node_modules/nested`,
    ]));
    expect(roots).not.toContain(path.join(root, 'packages'));
  });

  it('protects installed privileged storage helper and linked host-executed container modules', () => {
    const dependency = file('external-enclave-helper/runner.js');
    link(dependency, 'checkout/containers/enclave/agent-executor/runner.js');
    expect(discover()).toEqual(expect.arrayContaining([
      '/var/lib/awf/enclave-storage-helper.py', dependency,
    ]));
  });

  it('protects links inside dist and terminates cyclic directory graphs', () => {
    const dependency = file('dependencies/helper.js');
    link(dependency, 'checkout/dist/helper.js');
    link(project, 'checkout/node_modules/cycle');
    expect(discover()).toContain(dependency);
  });

  it('does not re-resolve every ancestor for ordinary runtime subdirectories', () => {
    const stat = jest.spyOn(jest.requireActual<typeof fs>('fs'), 'lstatSync');
    discover();
    const baseline = stat.mock.calls.length;
    stat.mockClear();
    fs.mkdirSync(path.join(project, 'node_modules', ...Array.from({ length: 24 }, () => 'nested')), {
      recursive: true,
    });
    discover();
    expect(stat.mock.calls.length - baseline).toBeLessThan(24);
  });
});
