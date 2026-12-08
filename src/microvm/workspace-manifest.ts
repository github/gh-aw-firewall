import { createHash } from 'crypto';
import { createReadStream, promises as fs, type Stats } from 'fs';
import * as path from 'path';
import { assertContained, normalizeRelative } from './workspace-guards';

export interface MicrovmWorkspaceManifestEntry {
  readonly type: 'file' | 'directory' | 'symlink';
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly size: number;
  readonly digest?: string;
  readonly target?: string;
}

export type MicrovmWorkspaceManifest = ReadonlyMap<
  string,
  MicrovmWorkspaceManifestEntry
>;

export async function buildMicrovmWorkspaceManifest(
  root: string,
): Promise<MicrovmWorkspaceManifest> {
  const manifest = new Map<string, MicrovmWorkspaceManifestEntry>();
  await walkMicrovmWorkspaceTree(root, root, async (absolutePath, relativePath, stat) => {
    if (relativePath === '') return;
    const mode = stat.mode & 0o7777;
    if (stat.isDirectory()) {
      manifest.set(relativePath, {
        type: 'directory',
        mode,
        uid: stat.uid,
        gid: stat.gid,
        size: 0,
      });
    } else if (stat.isFile()) {
      manifest.set(relativePath, {
        type: 'file',
        mode,
        uid: stat.uid,
        gid: stat.gid,
        size: stat.size,
        digest: await sha256File(absolutePath),
      });
    } else if (stat.isSymbolicLink()) {
      manifest.set(relativePath, {
        type: 'symlink',
        mode,
        uid: stat.uid,
        gid: stat.gid,
        size: stat.size,
        target: await fs.readlink(absolutePath),
      });
    }
  });
  return manifest;
}

export function assertNoWorkspaceConflicts(
  original: MicrovmWorkspaceManifest,
  guest: MicrovmWorkspaceManifest,
  current: MicrovmWorkspaceManifest,
): void {
  const paths = new Set([...original.keys(), ...guest.keys(), ...current.keys()]);
  const conflicts: string[] = [];
  for (const relativePath of paths) {
    const before = original.get(relativePath);
    const after = guest.get(relativePath);
    const live = current.get(relativePath);
    if (entriesEqual(before, after)) {
      if (!entriesEqual(before, live)) conflicts.push(relativePath);
      continue;
    }
    if (!entriesEqual(before, live) && !entriesEqual(after, live)) conflicts.push(relativePath);
  }
  if (conflicts.length > 0) {
    throw new Error(
      `Workspace changed concurrently at ${conflicts.slice(0, 20).join(', ')}` +
      (conflicts.length > 20 ? ` and ${conflicts.length - 20} more paths` : ''),
    );
  }
}

export function assertExactWorkspaceManifest(
  expected: MicrovmWorkspaceManifest,
  actual: MicrovmWorkspaceManifest,
  label: string,
): void {
  const mismatches: string[] = [];
  const paths = new Set([...expected.keys(), ...actual.keys()]);
  for (const relativePath of paths) {
    if (!entriesEqual(expected.get(relativePath), actual.get(relativePath))) {
      mismatches.push(relativePath);
    }
  }
  if (mismatches.length > 0) {
    throw new Error(
      `microVM ${label} diverged during staging at ${mismatches.slice(0, 20).join(', ')}` +
      (mismatches.length > 20 ? ` and ${mismatches.length - 20} more paths` : ''),
    );
  }
}

export type MicrovmWorkspaceTreeVisitor = (
  absolutePath: string,
  relativePath: string,
  stat: Stats,
) => Promise<void | 'skip'>;

export async function walkMicrovmWorkspaceTree(
  root: string,
  safetyRoot: string,
  visitor: MicrovmWorkspaceTreeVisitor,
): Promise<void> {
  const resolvedRoot = path.resolve(root);
  const resolvedSafetyRoot = path.resolve(safetyRoot);
  assertContained(resolvedSafetyRoot, resolvedRoot, 'tree root');
  const walk = async (current: string): Promise<void> => {
    const stat = await fs.lstat(current);
    const relativePath = normalizeRelative(path.relative(resolvedSafetyRoot, current));
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(current);
      if (path.isAbsolute(target)) {
        throw new Error(`Absolute symlink is not safe for microVM workspace: ${current}`);
      }
      assertContained(
        resolvedSafetyRoot,
        path.resolve(path.dirname(current), target),
        `symlink target for ${current}`,
      );
    } else if (!stat.isFile() && !stat.isDirectory()) {
      throw new Error(`Special filesystem entry is not safe for microVM workspace: ${current}`);
    }
    const result = await visitor(current, relativePath, stat);
    if (!stat.isDirectory() || result === 'skip') return;
    const entries = await fs.readdir(current);
    entries.sort();
    for (const entry of entries) await walk(path.join(current, entry));
  };
  await walk(resolvedRoot);
}

function entriesEqual(
  left: MicrovmWorkspaceManifestEntry | undefined,
  right: MicrovmWorkspaceManifestEntry | undefined,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}
