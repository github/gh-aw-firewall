import { promises as fs } from 'fs';
import * as path from 'path';

export async function assertRegularFile(filePath: string, label: string) {
  const stat = await fs.lstat(filePath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`${label} must be a regular file: ${filePath}`);
  }
  return stat;
}

export function assertSafeDiskPath(filePath: string): void {
  if (filePath.includes(',') || filePath.includes(';') || filePath.includes('\0')) {
    throw new Error(`NVX disk path contains an unsupported delimiter: ${filePath}`);
  }
}

export function assertContained(root: string, candidate: string, label: string): void {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`${label} escapes ${root}: ${candidate}`);
  }
}

export function pathsOverlap(left: string, right: string): boolean {
  return isWithin(left, right) || isWithin(right, left);
}

export function isWithin(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(root === '/' ? '/' : `${root}/`);
}
