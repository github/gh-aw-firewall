import * as fs from 'fs';
import * as path from 'path';
import { logger } from './logger';
import { fixArtifactPermissionsForRootless } from './artifact-permissions';
import {
  hasPrivateDiagnostics,
  publicArtifactPaths,
} from './artifact-public-permissions';
import { preserveEnclaveAudit } from './artifact-enclave-handoff';
import { artifactDescriptors } from './artifact-preservation/descriptors';
import { preserveDirectory } from './artifact-preservation/directory-preserve';
import type { ImageManifestConfig } from './image-resolver';
import { resolveEnclavePaths } from './enclave/paths';
import { resolveRunnerVisibleHostPath } from './services/host-path-prefix';
import { openArtifactDirectory } from './resolved-config-artifact';

export { handoffPrivateEnclaveAudit } from './artifact-enclave-handoff';

/**
 * Copies the iptables audit dump from the init-signal volume to the audit directory.
 * Must be called BEFORE stopContainers() because `docker compose down -v` destroys
 * the init-signal volume. Returns false if a destination is unsafe or a required
 * audit copy fails; a missing optional enclave session directory is tolerated.
 */
export function preserveIptablesAudit(
  workDir: string,
  auditDir?: string,
): boolean {
  const iptablesAuditSrc = path.join(workDir, 'init-signal', 'iptables-audit.txt');
  const enclavePaths = resolveEnclavePaths(workDir);
  const enclaveRoot = enclavePaths.root;
  const targetAuditDir = path.resolve(auditDir || path.join(workDir, 'audit'));
  let auditDirectoryFd: number;
  try {
    auditDirectoryFd = openArtifactDirectory(targetAuditDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    logger.warn(`Could not validate audit directory: ${targetAuditDir}`, error);
    return false;
  }
  try {
    let complete = true;

    if (fs.existsSync(iptablesAuditSrc)) {
      try {
        const fd = fs.openSync(`/proc/self/fd/${auditDirectoryFd}/iptables-audit.txt`, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, fs.readFileSync(iptablesAuditSrc));
          fs.fchmodSync(fd, 0o644);
        } finally {
          fs.closeSync(fd);
        }
        logger.debug('Copied iptables audit state to audit directory');
      } catch (error) {
        complete = false;
        logger.warn('Could not safely preserve iptables audit file:', error);
      }
    }

    if (fs.existsSync(enclaveRoot)) {
      if (!preserveEnclaveAudit(auditDirectoryFd, targetAuditDir)) complete = false;
    }
    return complete;
  } finally {
    fs.closeSync(auditDirectoryFd);
  }
}

type PreserveCleanupArtifactsOptions = {
  proxyLogsDir?: string;
  tokenLogDir?: string;
  auditDir?: string;
  sessionStateDir?: string;
  dockerHostPathPrefix?: string;
  imageRegistry?: string;
  imageTag?: string;
  agentImage?: string;
  images?: ImageManifestConfig['images'];
};

export function preserveCleanupArtifacts(
  workDir: string,
  { proxyLogsDir, tokenLogDir, auditDir, sessionStateDir, dockerHostPathPrefix, imageRegistry, imageTag, agentImage, images }: PreserveCleanupArtifactsOptions = {},
): void {
  const context = { workDir, proxyLogsDir, tokenLogDir, auditDir, sessionStateDir, dockerHostPathPrefix };
  for (const descriptor of artifactDescriptors) {
    if ('preserve' in descriptor) {
      descriptor.preserve(context);
      continue;
    }
    if (descriptor.enabled && !descriptor.enabled(context)) continue;
    descriptor.beforePreserve?.(context);
    const configuredDir = descriptor.runtimeOption ? context[descriptor.runtimeOption] : undefined;
    const runtimeDir = configuredDir && descriptor.pathSource === 'runner-visible'
      ? resolveRunnerVisibleHostPath(configuredDir, dockerHostPathPrefix)
      : configuredDir;
    const preservedDir = preserveDirectory({ ...descriptor.directory, workDir, runtimeDir });
    descriptor.afterPreserve?.(preservedDir, context);
  }

  fixArtifactPermissionsForRootless(
    [
      ...(auditDir && fs.existsSync(auditDir) && hasPrivateDiagnostics(auditDir)
        ? publicArtifactPaths(auditDir)
        : [auditDir]),
      sessionStateDir,
    ],
    dockerHostPathPrefix,
    imageRegistry,
    imageTag,
    agentImage,
    undefined,
    images,
  );
}

type RemoveWorkDirectoriesOptions = Pick<
  PreserveCleanupArtifactsOptions,
  'dockerHostPathPrefix' | 'imageRegistry' | 'imageTag' | 'agentImage' | 'images'
>;

export function removeWorkDirectories(workDir: string, options: RemoveWorkDirectoriesOptions = {}): void {
  fs.rmSync(workDir, { recursive: true, force: true });

  const chrootHomeDir = `${workDir}-chroot-home`;
  if (fs.existsSync(chrootHomeDir)) {
    try {
      fs.rmSync(chrootHomeDir, { recursive: true, force: true });
    } catch (error: unknown) {
      // In rootless Docker, files created inside the container may be owned by
      // remapped UIDs that the host process cannot delete. Fix permissions via
      // a privileged container, then retry removal.
      if (error && typeof error === 'object' && 'code' in error && error.code === 'EACCES') {
        logger.debug('Chroot home removal failed with EACCES; attempting rootless permission repair');
        fixArtifactPermissionsForRootless(
          [chrootHomeDir],
          options.dockerHostPathPrefix,
          options.imageRegistry,
          options.imageTag,
          options.agentImage,
          undefined,
          options.images,
        );
        try {
          fs.rmSync(chrootHomeDir, { recursive: true, force: true });
        } catch (retryError) {
          // Non-fatal: chroot-home will be cleaned by the post-step
          // (install_copilot_cli.sh's sudo cleanup) or runner infrastructure.
          logger.debug(`Could not remove chroot home directory after permission repair: ${chrootHomeDir}`, retryError);
        }
      } else {
        // Non-fatal: same reasoning — defer to post-step cleanup.
        logger.debug('Failed to remove chroot home directory:', error);
      }
    }
  }
}
