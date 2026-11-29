import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger';
import { isBenignArtifactPermissionError } from '../artifact-permissions';
import { chmodRuntimeArtifacts } from '../artifact-public-permissions';
import { getStartupDiagnosticPath } from '../logs/startup-diagnostics';
import { preservedArtifactDirectory } from '../log-paths';

export type PreserveDirectoryOptions = {
  runtimeDir?: string;
  runtimeSubdir?: string;
  workDir: string;
  workSubdir: string;
  destinationBaseName: string;
  availableLabel: string;
  preservedLabel: string;
  permissionErrorMessage: string;
  preserveErrorMessage: string;
  chmodPreservedDir?: boolean;
  chmodRuntimeDir?: 'recursive' | 'direct-files' | false;
};

export function preserveDirectory({
  runtimeDir,
  runtimeSubdir,
  workDir,
  workSubdir,
  destinationBaseName,
  availableLabel,
  preservedLabel,
  permissionErrorMessage,
  preserveErrorMessage,
  chmodPreservedDir = false,
  chmodRuntimeDir = 'recursive',
}: PreserveDirectoryOptions): string | undefined {
  if (runtimeDir) {
    const targetDir = runtimeSubdir ? path.join(runtimeDir, runtimeSubdir) : runtimeDir;
    if (fs.existsSync(targetDir)) {
      try {
        if (chmodRuntimeDir) chmodRuntimeArtifacts(targetDir, chmodRuntimeDir);
        logger.info(`${availableLabel} available at: ${targetDir}`);
      } catch (error) {
        if (isBenignArtifactPermissionError(error)) {
          logger.debug(
            `${permissionErrorMessage} Permission repair was denied for ${targetDir}; ` +
              'this is expected on restricted runners and does not affect the run.',
          );
        } else {
          logger.warn(permissionErrorMessage, error);
        }
      }
      return targetDir;
    }
    return undefined;
  }

  const sourceDir = path.join(workDir, workSubdir);
  const destinationDir = preservedArtifactDirectory(workDir, destinationBaseName);
  if (fs.existsSync(sourceDir) && fs.readdirSync(sourceDir).length > 0) {
    try {
      fs.renameSync(sourceDir, destinationDir);
      logger.info(`${preservedLabel} preserved at: ${destinationDir}`);
    } catch (error) {
      logger.debug(preserveErrorMessage, error);
      return undefined;
    }
    if (chmodPreservedDir) {
      // Best-effort: files written by a container user (e.g. squid UID 13) are
      // not owned by the runner, so a host-side chmod is denied. The directory
      // is already preserved at this point, and the in-container repair in
      // container-stop.ts is the authoritative fix, so never mask the
      // successful preservation with a chmod failure.
      try {
        chmodRuntimeArtifacts(destinationDir, 'recursive');
      } catch (error) {
        if (isBenignArtifactPermissionError(error)) {
          logger.debug(
            `${permissionErrorMessage} Permission repair was denied for ${destinationDir}; ` +
              'this is expected on restricted runners and does not affect the run.',
          );
        } else {
          logger.debug(permissionErrorMessage, error);
        }
      }
    }
    return destinationDir;
  }
  return undefined;
}

export function preserveHostStartupDiagnostic(proxyLogsDir: string): void {
  const diagnosticPath = getStartupDiagnosticPath(proxyLogsDir);
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(
      diagnosticPath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0),
    );
    if (!fs.fstatSync(descriptor).isFile()) return;
    fs.fchmodSync(descriptor, 0o644);
    logger.info(`Startup diagnostic available at: ${diagnosticPath}`);
  } catch (error) {
    logger.debug('Could not fix startup diagnostic permissions:', error);
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
  }
}
