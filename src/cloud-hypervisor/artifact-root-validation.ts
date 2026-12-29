import { promises as fs } from 'fs';
import * as path from 'path';
import { markHostPreflightError } from './host-preflight-progress';
import { CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT } from './manager-types';
import {
  findMountForPath,
  mountRejectsExecution,
  type CloudHypervisorMountDescription,
} from './preflight-diagnostics';

export async function prepareArtifactRoot(invocationRoot?: string): Promise<string> {
  if (invocationRoot !== undefined) {
    if (!/^\/run\/awf-cloud-hypervisor\/enclave-storage\/[0-9a-f]{32}\/artifacts$/.test(invocationRoot) ||
      await fs.realpath(invocationRoot) !== invocationRoot) {
      throw markHostPreflightError(new Error('Invalid invocation artifact root'), 'requirement-not-met');
    }
    await assertExecCapableArtifactRoot(invocationRoot);
    return invocationRoot;
  }

  const root = CLOUD_HYPERVISOR_ARTIFACT_SNAPSHOT_ROOT;
  for (const directory of [path.dirname(root), root]) {
    await fs.mkdir(directory, { recursive: true, mode: 0o711 });
    await fs.chmod(directory, 0o711);
  }
  await assertExecCapableArtifactRoot(root);
  return root;
}

/**
 * Fails closed before any artifact is staged when the trusted-artifact root
 * sits on a `noexec` mount. Without this the copy succeeds and the failure
 * only surfaces later as an opaque `EACCES` from the `--version` probe,
 * which aborts the whole engine run. See gh-aw-firewall#8827.
 *
 * Best effort: when `/proc/self/mountinfo` is unreadable or has no matching
 * entry the staging continues, and the digest-verified `--version` probe
 * remains the authoritative execution check.
 */
async function assertExecCapableArtifactRoot(directory: string): Promise<void> {
  let resolvedDirectory = directory;
  try {
    resolvedDirectory = await fs.realpath(directory);
  } catch {
    // Fall back to the lexical path so mountinfo can still detect noexec.
  }
  let mount: CloudHypervisorMountDescription | undefined;
  try {
    mount = findMountForPath(
      await fs.readFile('/proc/self/mountinfo', 'utf8'),
      resolvedDirectory,
    );
  } catch {
    return;
  }
  if (!mount || !mountRejectsExecution(mount)) return;
  throw markHostPreflightError(new Error(
    `Cloud Hypervisor trusted artifact root "${directory}" is on a mount that rejects ` +
    `execution (mount: ${mount.mountPoint} type=${mount.filesystemType} ` +
    `source=${mount.source} options=${mount.options} superblock=${mount.superblockOptions}); ` +
    'remount it without "noexec" so the staged cloud-hypervisor binary can be executed',
  ), 'mount-noexec');
}
