import * as fs from 'fs';
import * as path from 'path';
import { contains, MountIdentity, parseSocketMountInfo } from '../../private-host-socket-mount-info';

function coordinate(candidate: string, mounts: MountIdentity[]): { device: string; root: string } | undefined {
  const covering = mounts.filter(mount => contains(mount.mountPoint, candidate))
    .sort((left, right) => right.mountPoint.length - left.mountPoint.length)[0];
  // Identical stacks are safe only when child mount visibility is unambiguous.
  const ambiguousAncestor = mounts.some(mount => contains(mount.mountPoint, candidate) &&
    mounts.filter(other => other.mountPoint === mount.mountPoint).length > 1 &&
    mounts.some(child => child.mountPoint !== mount.mountPoint &&
      contains(mount.mountPoint, child.mountPoint)));
  if (ambiguousAncestor || (covering && mounts.some(mount =>
    mount.mountPoint === covering.mountPoint &&
    (mount.device !== covering.device || mount.root !== covering.root)))) {
    throw new Error(`Cannot safely protect host executables through stacked mounts: ${candidate}`);
  }
  return covering && {
    device: covering.device,
    root: path.join(covering.root, path.relative(covering.mountPoint, candidate)),
  };
}

function* files(
  root: string,
  excluded: string[] = [],
  ancestors = new Set<string>(),
): Generator<[string, fs.BigIntStats]> {
  if (excluded.some(protectedRoot => root === protectedRoot ||
    root.startsWith(protectedRoot === '/' ? '/' : `${protectedRoot}/`))) return;
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(root, { bigint: true });
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(
      (error as NodeJS.ErrnoException).code ?? '',
    )) return;
    throw error;
  }
  if (stat.isFile()) yield [root, stat];
  if (stat.isDirectory()) {
    const identity = `${stat.dev}:${stat.ino}`;
    if (ancestors.has(identity)) {
      throw new Error(`Cannot safely protect host executables through recursive mount: ${root}`);
    }
    ancestors.add(identity);
    try {
      let entries: string[];
      try {
        entries = fs.readdirSync(root);
      } catch (error) {
        // A directory can disappear between lstat and readdir.
        if (['ENOENT', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
        throw error;
      }
      for (const entry of entries) {
        yield* files(path.join(root, entry), excluded, ancestors);
      }
    } finally {
      ancestors.delete(identity);
    }
  }
}

function hostMounts(): MountIdentity[] {
  const mountInfo = '/proc/self/mountinfo';
  return process.platform === 'linux'
    ? parseSocketMountInfo(fs.readFileSync(mountInfo, 'utf8'))
    : [];
}

/** Find aliases which realpath cannot identify, including mounts nested inside a share. */
export function executableAliases(
  sources: string[],
  roots: string[],
  mounts = hostMounts(),
): string[] {
  const aliases = new Set<string>();
  const identities = roots.flatMap(root =>
    [root, ...mounts.filter(mount => contains(root, mount.mountPoint)).map(mount => mount.mountPoint)]
      .flatMap(scope => {
        const identity = coordinate(scope, mounts);
        return identity ? [identity] : [];
      }));
  for (const source of sources) {
    const scopes = [source, ...mounts.filter(mount => contains(source, mount.mountPoint))
      .map(mount => mount.mountPoint)];
    for (const scope of scopes) {
      const identity = coordinate(scope, mounts);
      if (!identity) continue;
      for (const root of identities) {
        if (root.device !== identity.device) continue;
        if (contains(root.root, identity.root)) aliases.add(scope);
        else if (contains(identity.root, root.root)) {
          aliases.add(path.join(scope, path.relative(identity.root, root.root)));
        }
      }
    }
  }

  // Only inspect protected trees when writable shares contain hardlink candidates.
  const candidates = new Map<string, string[]>();
  const excluded = [...new Set([...roots, ...aliases])].sort((left, right) => left.length - right.length)
    .filter((root, index, all) => !all.slice(0, index).some(parent => contains(parent, root)));
  const writableRoots = sources.filter((source, index) =>
    !sources.some((other, otherIndex) => otherIndex !== index &&
      contains(other, source) && (other !== source || otherIndex < index)));
  for (const source of writableRoots) {
    for (const [file, stat] of files(source, excluded)) {
      if (stat.nlink < 2n) continue;
      const key = `${stat.dev}:${stat.ino}`;
      candidates.set(key, [...(candidates.get(key) ?? []), file]);
    }
  }
  if (candidates.size) {
    const visited = new Set<string>();
    for (const root of roots) {
      // pkg snapshot entries all report dev:ino 0:0 and cannot share host hard links.
      if ('pkg' in process && contains('/snapshot', root)) continue;
      if (visited.has(root)) continue;
      visited.add(root);
      for (const [, stat] of files(root)) {
        const key = `${stat.dev}:${stat.ino}`;
        for (const alias of candidates.get(key) ?? []) aliases.add(alias);
        candidates.delete(key);
        if (!candidates.size) return [...aliases];
      }
    }
  }
  return [...aliases];
}
