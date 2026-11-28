import { promises as fs } from 'fs';
import * as path from 'path';
import { HOST_EXECUTOR_STORAGE_ROOT } from '../enclave/host-executor-journal';
import type { HostExecutorResourceJournal } from '../enclave/host-executor-resource-journal';
import { assertTrustedAncestorChain } from './artifact-trust';
import { HostPreflightReporter, markHostPreflightError } from './host-preflight-progress';

export async function prepareTrustedStorageRoot(
  root: string, journal: HostExecutorResourceJournal, report: HostPreflightReporter,
): Promise<void> {
  await report.check('storage-ancestor', () => assertTrustedAncestorChain('invocation storage parent', path.dirname(HOST_EXECUTOR_STORAGE_ROOT), {
    uid: 0, access: fs.access, lstat: fs.lstat, sha256: async () => '',
  }));
  const base = path.dirname(HOST_EXECUTOR_STORAGE_ROOT);
  await report.check('storage-parent', async () => {
    try {
      await fs.mkdir(base, { mode: 0o711 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const baseIdentity = await fs.lstat(base);
    if (!baseIdentity.isDirectory() || baseIdentity.isSymbolicLink() || baseIdentity.uid !== 0 ||
      (baseIdentity.mode & 0o022) !== 0 || await fs.realpath(base) !== base) {
      throw markHostPreflightError(new Error('Untrusted invocation storage ancestor'),
        baseIdentity.isSymbolicLink() ? 'ancestor-symlink' : !baseIdentity.isDirectory() ? 'file-type' :
          baseIdentity.uid !== 0 ? 'ancestor-owner' : (baseIdentity.mode & 0o022) !== 0 ? 'ancestor-writable' : 'requirement-not-met');
    }
  });
  await report.check('storage-root', async () => {
    try {
      await fs.mkdir(HOST_EXECUTOR_STORAGE_ROOT, { mode: 0o711 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    await assertTrustedAncestorChain('invocation storage', HOST_EXECUTOR_STORAGE_ROOT, {
      uid: 0, access: fs.access, lstat: fs.lstat, sha256: async () => '',
    });
    const parent = await fs.lstat(HOST_EXECUTOR_STORAGE_ROOT);
    if (!parent.isDirectory() || parent.isSymbolicLink() || parent.uid !== 0 ||
      (parent.mode & 0o777) !== 0o711 || await fs.realpath(HOST_EXECUTOR_STORAGE_ROOT) !== HOST_EXECUTOR_STORAGE_ROOT) {
      throw markHostPreflightError(new Error('Untrusted invocation storage parent'),
        parent.isSymbolicLink() ? 'file-symlink' : !parent.isDirectory() ? 'file-type' :
          parent.uid !== 0 ? 'file-owner' : 'requirement-not-met');
    }
    await journal.prepareStorage();
    await fs.mkdir(root, { mode: 0o711 });
    await journal.captureStorageDirectory();
  });
}
