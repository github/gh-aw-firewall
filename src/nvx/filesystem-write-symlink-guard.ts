import * as path from 'path';
import type { NvxFilesystemWritePolicyOptions } from './filesystem-write-policy';

export async function assertNoSymlinkComponents(
  root: string,
  candidate: string,
  guestPath: string,
  realpath: (target: string) => Promise<string>,
  lstat: NonNullable<NvxFilesystemWritePolicyOptions['lstat']>,
): Promise<Awaited<ReturnType<typeof lstat>>> {
  const relative = path.relative(root, candidate);
  let current = root;
  let finalStat: Awaited<ReturnType<typeof lstat>> | undefined;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment);
    let stat: Awaited<ReturnType<typeof lstat>>;
    try {
      stat = await lstat(current);
    } catch {
      throw new Error(
        `filesystem.allowWrite path does not exist on the host: ${guestPath}`,
      );
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`filesystem.allowWrite path must not contain symlinks: ${guestPath}`);
    }
    let canonical: string;
    try {
      canonical = await realpath(current);
    } catch {
      throw new Error(
        `filesystem.allowWrite path does not exist on the host: ${guestPath}`,
      );
    }
    if (canonical !== current) {
      throw new Error(`filesystem.allowWrite path must be canonical: ${guestPath}`);
    }
    finalStat = stat;
  }
  if (!finalStat) throw new Error(`filesystem.allowWrite path is invalid: ${guestPath}`);
  return finalStat;
}
