import * as fs from 'fs';
import * as path from 'path';
import type { WrapperConfig } from './types';
import { resolvePathThroughExistingAncestor } from './enclave/mount-policy';

const PRIVATE_FILESYSTEMS = new Set(['ext4', 'xfs', 'tmpfs']);
const INSPECTABLE_FILESYSTEMS = new Set([
  ...PRIVATE_FILESYSTEMS, 'proc', 'sysfs', 'devtmpfs', 'devpts', 'mqueue',
  'cgroup', 'cgroup2', 'securityfs', 'debugfs', 'tracefs', 'configfs',
  'hugetlbfs', 'bpf', 'binfmt_misc', 'ramfs',
  'pstore', 'efivarfs', 'fusectl',
]);

export interface MountIdentity {
  device: string;
  root: string;
  mountPoint: string;
  filesystem: string;
  propagation: string[];
  superOptions: string[];
}

export interface PrivateDirectory {
  original: string;
  resolved: string;
  identity: MountIdentity;
  ancestors: string[];
}

export function failure(reason: string): Error {
  return new Error(`Private host socket isolation could not be established: ${reason}`);
}

export function contains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('../'));
}

export function overlaps(left: string, right: string): boolean {
  return contains(left, right) || contains(right, left);
}

function decodeMountPath(value: string): string {
  return value.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** Kernel filesystem coordinates also identify bind aliases that realpath cannot resolve. */
export function parseSocketMountInfo(text: string): MountIdentity[] {
  const lines = text.trim().split('\n');
  return lines.map(line => {
    const fields = line.split(' ');
    const separator = fields.indexOf('-');
    if (separator < 6 || fields.length < separator + 4 || !/^\d+:\d+$/.test(fields[2])) {
      throw failure('uninspectable mount table');
    }
    const root = decodeMountPath(fields[3]);
    const mountPoint = decodeMountPath(fields[4]);
    const filesystem = fields[separator + 1];
    // Host Docker namespace handles have roots such as "net:[4026532273]".
    // They are not filesystem paths; coordinate() still refuses to export them.
    if ((!path.isAbsolute(root) && filesystem !== 'nsfs') || !path.isAbsolute(mountPoint)) {
      throw failure('invalid mount path');
    }
    return {
      device: fields[2], root, mountPoint, filesystem,
      propagation: fields.slice(6, separator),
      superOptions: fields[separator + 3].split(','),
    };
  });
}

export function coordinate(candidate: string, mounts: MountIdentity[]): MountIdentity {
  if (candidate.split('/').some(component => component === '.' || component === '..')) {
    throw failure('path traversal components are unsupported');
  }
  // existsSync alone would mistake a dangling symlink or an inaccessible path
  // for a missing source. Require realpath on every existing ancestor.
  let ancestor = candidate;
  for (;;) {
    try {
      fs.lstatSync(ancestor);
      fs.realpathSync.native(ancestor);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      // lstat succeeds for a dangling symlink: it must not be treated as absent.
      try {
        if (fs.lstatSync(ancestor).isSymbolicLink()) throw failure('dangling mount-source symlink');
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== 'ENOENT') throw statError;
      }
      ancestor = parent;
    }
  }
  const resolved = resolvePathThroughExistingAncestor(candidate);
  const covering = mounts.filter(mount => contains(mount.mountPoint, resolved))
    .sort((left, right) => right.mountPoint.length - left.mountPoint.length)[0];
  if (covering && mounts.filter(mount => mount.mountPoint === covering.mountPoint).length !== 1) {
    throw failure('ambiguous stacked host mounts');
  }
  if (!covering || !INSPECTABLE_FILESYSTEMS.has(covering.filesystem) || covering.filesystem === 'proc') {
    throw failure('unsupported host filesystem');
  }
  return { ...covering, root: path.join(covering.root, path.relative(covering.mountPoint, resolved)) };
}

export function assertDisjoint(roots: PrivateDirectory[], mounts: MountIdentity[]): void {
  for (const mount of mounts) {
    if (roots.some(root => root.identity.device === mount.device && overlaps(root.identity.root, mount.root))) {
      throw failure(`agent-visible mount "${mount.mountPoint}" overlaps a private directory`);
    }
  }
}

export function inspectHostSource(source: string, mounts: MountIdentity[]): MountIdentity[] {
  const identity = coordinate(source, mounts);
  const resolved = resolvePathThroughExistingAncestor(source);
  const nested = mounts.filter(mount => contains(resolved, mount.mountPoint));
  if (nested.some(mount => !INSPECTABLE_FILESYSTEMS.has(mount.filesystem) || mount.filesystem === 'proc')) {
    throw failure('unsupported nested host filesystem');
  }
  return [identity, ...nested];
}

export function assertAgentMountsIsolated(roots: PrivateDirectory[], mounts: MountIdentity[], rootMount: MountIdentity): void {
  const currentRoots = mounts.filter(mount => mount.mountPoint === '/');
  if (currentRoots.length !== 1 || JSON.stringify(currentRoots[0]) !== JSON.stringify(rootMount)) {
    throw failure('container root mount changed during setup');
  }
  if (mounts.some(mount =>
    mount.propagation.length !== 0
    || (!INSPECTABLE_FILESYSTEMS.has(mount.filesystem)
      && !(mount.filesystem === 'overlay' && rootMount.filesystem === 'overlay' && mount.device === rootMount.device))
  )) throw failure('unsupported or propagating post-setup agent mounts');
  assertDisjoint(roots, mounts);
}

export function assertRootOverlayBackingsIsolated(
  roots: PrivateDirectory[], rootMount: MountIdentity, hostMounts: MountIdentity[], storagePaths: string[],
): void {
  if (rootMount.filesystem !== 'overlay') return;
  const storage = storagePaths.map(storagePath => coordinate(storagePath, hostMounts));
  const backings = rootMount.superOptions.flatMap(option => {
    if (option.startsWith('lowerdir=')) return option.slice('lowerdir='.length).split(':');
    if (option.startsWith('upperdir=') || option.startsWith('workdir=')) return [option.slice(option.indexOf('=') + 1)];
    return [];
  });
  if (!rootMount.superOptions.some(option => option.startsWith('lowerdir=')) || backings.length === 0) {
    throw failure('uninspectable container overlay backing paths');
  }
  for (const backing of backings) {
    const resolved = fs.realpathSync.native(decodeMountPath(backing));
    if (!path.isAbsolute(resolved) || !fs.statSync(resolved).isDirectory()) throw failure('invalid overlay backing path');
    const identity = coordinate(resolved, hostMounts);
    if (!storage.some(candidate => identity.device === candidate.device && contains(candidate.root, identity.root))) {
      throw failure('overlay backing outside verified Docker storage');
    }
    assertDisjoint(roots, inspectHostSource(resolved, hostMounts));
  }
}

export function dockerStoragePaths(info: { DockerRootDir?: unknown; Driver?: unknown; DriverStatus?: unknown } | null): string[] {
  if (!info || typeof info.DockerRootDir !== 'string' || !path.isAbsolute(info.DockerRootDir)) {
    throw failure('uninspectable Docker storage');
  }
  const paths = [info.DockerRootDir];
  if (info.Driver === 'overlayfs' && Array.isArray(info.DriverStatus)
    && info.DriverStatus.some(entry => Array.isArray(entry)
      && entry[0] === 'driver-type' && entry[1] === 'io.containerd.snapshotter.v1')) {
    paths.push('/var/lib/containerd');
  }
  return paths;
}

function ancestorIdentities(resolved: string): string[] {
  const identities: string[] = [];
  for (let current = resolved;; current = path.dirname(current)) {
    const stat = fs.statSync(current, { bigint: true });
    identities.push(`${stat.dev}:${stat.ino}`);
    if (current === '/') return identities;
  }
}

function assertSocketLinks(directory: string): void {
  for (const name of fs.readdirSync(directory)) {
    const entry = path.join(directory, name);
    const stat = fs.lstatSync(entry);
    if (stat.isSymbolicLink() || (stat.isSocket() && stat.nlink !== 1)) {
      throw failure('private directories must not contain symlinks or hard-linked sockets');
    }
    if (stat.isDirectory()) assertSocketLinks(entry);
  }
}

export function readPrivateDirectories(config: WrapperConfig, mounts: MountIdentity[]): PrivateDirectory[] {
  return (config.privateHostSocketDirs ?? []).map(original => {
    if (typeof original !== 'string' || !path.isAbsolute(original)) throw failure('directories must be absolute');
    if (original.split('/').some(component => component === '.' || component === '..')) {
      throw failure('path traversal components are unsupported');
    }
    const resolved = fs.realpathSync.native(original);
    if (!fs.statSync(resolved).isDirectory()) throw failure('a declared directory does not exist');
    const identity = coordinate(resolved, mounts);
    if (!PRIVATE_FILESYSTEMS.has(identity.filesystem)) throw failure('unsupported private-directory filesystem');
    if (mounts.some(mount => mount.mountPoint !== resolved && contains(resolved, mount.mountPoint))) {
      throw failure('private directories must not contain descendant mounts');
    }
    assertSocketLinks(resolved);
    return { original, resolved, identity, ancestors: ancestorIdentities(resolved) };
  });
}

export function assertNestedTargetHasNoSymlink(source: string, parent: string, target: string): void {
  let current = source;
  for (const component of path.relative(parent, target).split(path.sep)) {
    current = path.join(current, component);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) throw failure(`symlink in composed mount target "${target}"`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}
