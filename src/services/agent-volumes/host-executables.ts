import * as fs from 'fs';
import * as path from 'path';
import { getAgentHostPath, TRUSTED_HOST_PATH } from '../../host-path';
import { readGitHubPathEntries } from '../../github-env';
import { LocalSourceResolver, parseMount } from './mount-topology';

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative));
}

function realPath(candidate: string, optional = false): string {
  try {
    return fs.realpathSync(candidate);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (optional && code === 'EACCES') return candidate;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      try {
        if (fs.lstatSync(candidate).isSymbolicLink()) {
          return realPath(path.resolve(path.dirname(candidate), fs.readlinkSync(candidate)), optional);
        }
      } catch (linkError) {
        if (!['ENOENT', 'ENOTDIR'].includes((linkError as NodeJS.ErrnoException).code ?? '')) throw linkError;
      }
      const parent = path.dirname(candidate);
      return parent === candidate ? candidate : path.join(realPath(parent, optional), path.basename(candidate));
    }
    throw error;
  }
}

export function hostExecutableRoots(homes: string[], projectRoot: string): string[] {
  const agentPath = getAgentHostPath();
  const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : undefined;
  const canonicalEntrypoint = entrypoint ? realPath(entrypoint) : undefined;
  const roots = [
    ...(path.basename(projectRoot) === 'awf' || fs.existsSync(path.join(projectRoot, 'package.json'))
      ? [projectRoot] : []),
    process.execPath,
    '/usr', '/bin', '/sbin', '/lib', '/lib64', '/opt', '/etc',
    ...(entrypoint ? [entrypoint, path.dirname(entrypoint)] : []),
    ...(canonicalEntrypoint ? [canonicalEntrypoint, path.dirname(canonicalEntrypoint)] : []),
    ...homes.flatMap(home => [
      path.join(home, '.local/bin'), path.join(home, '.local/lib/awf'),
      path.join(home, '.docker/cli-plugins'),
    ]),
    ...(process.env.DOCKER_CONFIG ? [path.resolve(process.env.DOCKER_CONFIG, 'cli-plugins')] : []),
    ...[
      ...TRUSTED_HOST_PATH.split(path.delimiter),
      ...(agentPath === undefined ? [] : agentPath.split(path.delimiter)),
      ...readGitHubPathEntries(),
    ].map(entry => path.resolve(entry)),
  ];
  // Rootless wrapper/bundle layouts may live outside HOME.
  for (const root of [...roots]) {
    if (path.basename(root) === 'awf' && path.basename(path.dirname(root)) === 'lib') {
      roots.push(path.resolve(root, '../../bin'));
    }
  }
  // A system helper may itself be a symlink into a writable tool installation.
  for (const directory of TRUSTED_HOST_PATH.split(path.delimiter)) {
    try {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isSymbolicLink()) continue;
        const target = realPath(path.join(directory, entry.name));
        if (!roots.some(root => within(root, target))) roots.push(target);
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return [...new Set(roots)];
}

/**
 * Protect every source alias, not just its usual /host destination. Mount the
 * first child read-only so a writable ancestor cannot rename an install parent
 * and replace it. A missing or symlinked child instead makes the whole bind ro.
 */
export function protectHostExecutables(
  volumes: string[],
  protectedRoots: string[],
  resolveSource: LocalSourceResolver,
): string[] {
  const roots = [...new Set(protectedRoots.flatMap(root => {
    const lexical = path.resolve(root);
    return [lexical, realPath(lexical, true)];
  }))];
  const overlays = new Map<string, string>();
  const protectedVolumes = volumes.map(spec => {
    const mount = parseMount(spec);
    if (!mount || !path.isAbsolute(mount.source) || mount.source === '/dev/null' ||
      mount.mode.split(',').includes('ro')) return spec;
    const localSource = resolveSource(mount.source);
    if (!localSource) {
      throw new Error(`Cannot safely protect host executables through bind source: ${mount.source}`);
    }
    const source = realPath(path.resolve(localSource));
    const children = new Set<string>();
    for (const root of roots) {
      if (within(root, source)) return `${mount.source}:${mount.target}:ro`;
      if (within(source, root)) children.add(path.relative(source, root).split(path.sep)[0]);
    }
    for (const child of children) {
      const localChild = path.join(localSource, child);
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(localChild);
      } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        return `${mount.source}:${mount.target}:ro`;
      }
      if (stat.isSymbolicLink()) return `${mount.source}:${mount.target}:ro`;
      const target = path.posix.join(mount.target, child);
      overlays.set(target, `${path.join(mount.source, child)}:${target}:ro`);
    }
    return spec;
  });
  // These restrictions take precedence over custom mounts and allowWrite.
  return [
    ...protectedVolumes.filter(spec => !overlays.has(parseMount(spec)?.target ?? '')),
    ...overlays.values(),
  ];
}
