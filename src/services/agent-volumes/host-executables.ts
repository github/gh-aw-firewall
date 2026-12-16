import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getAgentHostPath, TRUSTED_HOST_PATH } from '../../host-path';
import { readGitHubPathEntries } from '../../github-env';
import { LocalSourceResolver, parseMount } from './mount-topology';
import { logger } from '../../logger';
import { openArtifactDirectory, resolveArtifactOwner } from '../../resolved-config-artifact';
import { executableAliases } from './executable-aliases';

function within(root: string, candidate: string): boolean {
  return root === candidate || candidate.startsWith(root.endsWith(path.sep) ? root : `${root}${path.sep}`);
}

export function resolveExecutablePathEntry(entry: string): string {
  if (entry === '~') return process.env.HOME || os.homedir();
  if (entry.startsWith(`~${path.sep}`)) {
    return path.resolve(process.env.HOME || os.homedir(), entry.slice(2));
  }
  return path.resolve(entry);
}

function realPath(candidate: string, optional = false, links?: Set<string>): string {
  let followed = 0;
  const resolve = (input: string): string => {
    const absolute = path.isAbsolute(input) ? input : `${process.cwd()}${path.sep}${input}`;
    const components = absolute.slice(path.parse(absolute).root.length).split(path.sep).filter(Boolean);
    let current = path.parse(absolute).root;
    for (let index = 0; index < components.length; index++) {
      if (components[index] === '.') continue;
      if (components[index] === '..') {
        current = path.dirname(current);
        continue;
      }
      const next = path.join(current, components[index]);
      try {
        if (fs.lstatSync(next).isSymbolicLink()) {
          if (++followed > 40) throw Object.assign(new Error(`Symlink loop resolving ${candidate}`), { code: 'ELOOP' });
          links?.add(next);
          // Relative link targets are relative to the resolved parent, not its lexical alias.
          const link = fs.readlinkSync(next);
          const target = path.isAbsolute(link) ? link : `${current}${path.sep}${link}`;
          links?.add(target);
          current = resolve(target);
        } else {
          current = next;
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR' || (optional && code === 'EACCES')) {
          return path.join(current, ...components.slice(index));
        }
        throw error;
      }
    }
    return current;
  };
  return resolve(candidate);
}

export function hostExecutableRoots(homes: string[], projectRoot: string): string[] {
  const agentPath = getAgentHostPath();
  const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
  const runtimeRoots = fs.existsSync(path.join(projectRoot, 'package.json'))
    ? ['dist', 'node_modules', 'package.json', 'containers'].map(child => path.join(projectRoot, child))
    : path.basename(projectRoot) === 'awf' ? [projectRoot] : [];
  const executableDirectories = [
    ...TRUSTED_HOST_PATH.split(path.delimiter),
    ...(agentPath === undefined ? [] : agentPath.split(path.delimiter)),
    ...readGitHubPathEntries(),
    ...homes.map(home => path.join(home, '.local/bin')),
  ].map(resolveExecutablePathEntry);
  const dockerConfigs = [
    ...[...new Set([...homes, process.env.HOME || os.homedir()])]
      .map(home => path.join(home, '.docker')),
    ...(process.env.DOCKER_CONFIG ? [path.resolve(process.env.DOCKER_CONFIG)] : []),
  ];
  const pluginDirectories = [
    ...dockerConfigs.map(directory => path.join(directory, 'cli-plugins')),
    '/usr/local/lib/docker/cli-plugins',
    '/usr/local/libexec/docker/cli-plugins',
    '/usr/lib/docker/cli-plugins',
    '/usr/libexec/docker/cli-plugins',
  ];
  const roots = [
    ...runtimeRoots,
    process.execPath,
    '/var/lib/awf/enclave-storage-helper.py',
    '/bin', '/sbin', '/lib', '/lib64', '/usr/lib', '/usr/lib64', '/etc',
    ...(entrypoint ? [entrypoint] : []),
    ...(process.env.AWF_LAUNCHER_PATH ? [path.resolve(process.env.AWF_LAUNCHER_PATH)] : []),
    ...homes.map(home => path.join(home, '.local/lib/awf')),
    ...executableDirectories,
  ];
  for (const directory of dockerConfigs) {
    const config = path.join(directory, 'config.json');
    roots.push(config);
    try {
      const parsed = JSON.parse(fs.readFileSync(config, 'utf8')) as { cliPluginsExtraDirs?: unknown };
      if (Array.isArray(parsed.cliPluginsExtraDirs)) {
        pluginDirectories.push(...parsed.cliPluginsExtraDirs
          .filter((entry): entry is string => typeof entry === 'string').map(entry => path.resolve(entry)));
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) &&
        !['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  roots.push(...pluginDirectories);
  // Rootless wrapper/bundle layouts may live outside HOME.
  for (const root of [...roots]) {
    if (path.basename(root) === 'awf' && path.basename(path.dirname(root)) === 'lib') {
      roots.push(path.resolve(root, '../../bin'));
    }
  }
  const links = new Set<string>();
  const visited = new Set<string>();
  const flatVisited = new Set<string>();
  const canonicalRoots = [...new Set(roots)].map(root => realPath(root, true, links));
  const scan = (directory: string, recursive: boolean, resolvedDirectory?: string): void => {
    const canonical = resolvedDirectory ?? realPath(directory, true, links);
    const scanned = recursive ? visited : flatVisited;
    if (scanned.has(canonical)) return;
    scanned.add(canonical);
    try {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const child = path.join(directory, entry.name);
        if (entry.isSymbolicLink()) {
          const target = realPath(child, true, links);
          roots.push(target);
          if (recursive) scan(target, true, target);
        } else if (recursive && entry.isDirectory()) {
          scan(child, true, path.join(canonical, entry.name));
        }
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  };
  for (const directory of [...executableDirectories, ...pluginDirectories]) scan(directory, false);
  for (const directory of runtimeRoots) {
    if (path.basename(directory) !== 'package.json') scan(directory, true);
  }
  return [...new Set([...roots, ...canonicalRoots, ...links])];
}

function reserveExecutableParent(source: string, child: string): boolean {
  try {
    const fd = openArtifactDirectory(source);
    try {
      // Anchor creation to the bind and create as its owner, never chown a
      // path another process could have substituted after mkdir.
      const { uid, gid } = fs.fstatSync(fd);
      if (uid !== resolveArtifactOwner().uid) return false;
      execFileSync('/bin/mkdir', ['-m', '700', '--', child], {
        cwd: `/proc/self/fd/${fd}`,
        ...(process.getuid?.() === 0 ? { uid, gid } : {}),
        env: {},
        stdio: 'ignore',
      });
      return fs.lstatSync(`/proc/self/fd/${fd}/${child}`).isDirectory();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Protect every source alias, not just its usual /host destination. Mount the
 * first child read-only so a writable ancestor cannot rename an install parent
 * and replace it. Only intermediate children are known to be directories.
 */
export function protectHostExecutables(
  volumes: string[],
  protectedRoots: string[],
  resolveSource: LocalSourceResolver,
  reservationExcludedRoots: string[] = [],
): string[] {
  const excludedRoots = reservationExcludedRoots.map(root => realPath(path.resolve(root)));
  const resolvedRoots = [...new Set(protectedRoots.flatMap(root => {
    const lexical = path.resolve(root);
    return [lexical, realPath(lexical, true)];
  }))].sort((left, right) => left.length - right.length);
  const roots: string[] = [];
  for (const root of resolvedRoots) {
    if (!roots.some(parent => within(parent, root))) roots.push(root);
  }
  const sources = volumes.flatMap(spec => {
    const mount = parseMount(spec);
    if (!mount || !path.isAbsolute(mount.source) || mount.source === '/dev/null' ||
      mount.mode.split(',').includes('ro')) return [];
    const local = resolveSource(mount.source);
    if (!local) throw new Error(`Cannot safely protect host executables through bind source: ${mount.source}`);
    return [realPath(path.resolve(local))];
  });
  roots.push(...executableAliases(sources, roots));
  const overlays = new Map<string, string>();
  const existingTargets = new Set(volumes.map(spec => parseMount(spec)?.target));
  const protectedVolumes = volumes.map(spec => {
    const mount = parseMount(spec);
    if (!mount || !path.isAbsolute(mount.source) || mount.source === '/dev/null' ||
      mount.mode.split(',').includes('ro')) return spec;
    const localSource = resolveSource(mount.source);
    if (!localSource) {
      throw new Error(`Cannot safely protect host executables through bind source: ${mount.source}`);
    }
    const source = realPath(path.resolve(localSource));
    const children = new Map<string, string>();
    for (const root of roots) {
      if (within(root, source)) return `${mount.source}:${mount.target}:ro`;
      if (within(source, root)) children.set(path.relative(source, root).split(path.sep)[0], root);
    }
    for (const [child, root] of children) {
      const localChild = path.join(localSource, child);
      let safeChild: boolean;
      try {
        safeChild = !fs.lstatSync(localChild).isSymbolicLink();
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
        safeChild = code === 'ENOENT' && root !== path.join(source, child) &&
          !excludedRoots.some(excluded => within(excluded, path.join(source, child))) &&
          reserveExecutableParent(source, child);
      }
      if (!safeChild) {
        logger.warn(`Protecting host executable path ${root} makes bind ${mount.source}:${mount.target} read-only; sibling tool data may no longer be writable.`);
        return `${mount.source}:${mount.target}:ro`;
      }
      const target = path.posix.join(mount.target, child);
      // An existing nested bind already pins and shadows this directory entry.
      // Protect its source independently; never replace a confidentiality mask.
      // Deeper masks remain safe because runc applies parents before children.
      if (existingTargets.has(target)) continue;
      overlays.set(target, `${path.join(mount.source, child)}:${target}:ro`);
    }
    return spec;
  });
  // These restrictions take precedence over custom mounts and allowWrite.
  return [
    ...protectedVolumes,
    ...overlays.values(),
  ];
}
