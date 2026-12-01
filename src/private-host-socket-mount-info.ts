import * as fs from 'fs';
import * as path from 'path';
import { resolvePathThroughExistingAncestor } from './enclave/mount-policy';

export const PRIVATE_FILESYSTEMS = new Set(['ext4', 'xfs', 'tmpfs']);
export const INSPECTABLE_FILESYSTEMS = new Set([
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

export function decodeMountPath(value: string): string {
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

export function inspectHostSource(source: string, mounts: MountIdentity[]): MountIdentity[] {
  const identity = coordinate(source, mounts);
  const resolved = resolvePathThroughExistingAncestor(source);
  const nested = mounts.filter(mount => contains(resolved, mount.mountPoint));
  if (nested.some(mount => !INSPECTABLE_FILESYSTEMS.has(mount.filesystem) || mount.filesystem === 'proc')) {
    throw failure('unsupported nested host filesystem');
  }
  return [identity, ...nested];
}

export function ancestorIdentities(resolved: string): string[] {
  const identities: string[] = [];
  for (let current = resolved;; current = path.dirname(current)) {
    const stat = fs.statSync(current, { bigint: true });
    identities.push(`${stat.dev}:${stat.ino}`);
    if (current === '/') return identities;
  }
}
