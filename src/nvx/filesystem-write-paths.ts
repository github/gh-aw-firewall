import * as path from 'path';
import type { NvxDirectoryExport } from './workspace-export';

export function deepestWritableExport(
  entries: readonly NvxDirectoryExport[],
  guestPath: string,
): NvxDirectoryExport | undefined {
  let match: NvxDirectoryExport | undefined;
  for (const entry of entries) {
    if (entry.mode !== 'rw') continue;
    if (!isWithin(guestPath, entry.target)) continue;
    if (!match || entry.target.length > match.target.length) match = entry;
  }
  return match;
}

export function normalizeAllowedPaths(allowWrite: readonly string[]): string[] {
  const normalized: string[] = [];
  for (const entry of allowWrite) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (!path.posix.isAbsolute(trimmed)) {
      throw new Error(`filesystem.allowWrite entries must be absolute: ${entry}`);
    }
    if (trimmed.split('/').includes('..')) {
      throw new Error(`filesystem.allowWrite entries must not traverse upwards: ${entry}`);
    }
    const candidate = path.posix.normalize(trimmed).replace(/\/+$/, '') || '/';
    if (!normalized.includes(candidate)) normalized.push(candidate);
  }
  return normalized
    .filter((candidate, _index, all) => !all.some(
      (other) => other !== candidate && isWithin(candidate, other),
    ))
    .sort();
}

function isWithin(candidate: string, root: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}
