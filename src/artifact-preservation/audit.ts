import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger';
import { isBenignArtifactPermissionError } from '../artifact-permissions';
import { chmodPublicArtifacts } from '../artifact-public-permissions';
import { preservedArtifactDirectory } from '../log-paths';

function copyDiagnostic(source: string, destination: string): void {
  const stat = fs.lstatSync(source);
  if (!stat.isDirectory()) {
    fs.cpSync(source, destination, { verbatimSymlinks: true });
    return;
  }

  // Recursive cpSync can create directories with the process default mode.
  fs.mkdirSync(destination, { mode: 0o700 });
  fs.chmodSync(destination, 0o700);
  for (const name of fs.readdirSync(source)) {
    copyDiagnostic(path.join(source, name), path.join(destination, name));
  }
  fs.chmodSync(destination, stat.mode & 0o777);
}

function moveDiagnostic(source: string, destination: string): void {
  let destinationStat: fs.Stats | undefined;
  try {
    destinationStat = fs.lstatSync(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (destinationStat?.isDirectory() && fs.lstatSync(source).isDirectory()) {
    for (const name of fs.readdirSync(source)) {
      moveDiagnostic(path.join(source, name), path.join(destination, name));
    }
    fs.rmdirSync(source);
    return;
  }

  try {
    fs.renameSync(source, destination);
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
  }

  // Stage privately on the destination filesystem so publication still replaces
  // existing files atomically without following destination symlinks.
  const staging = fs.mkdtempSync(path.join(path.dirname(destination), '.awf-'));
  try {
    fs.chmodSync(staging, 0o700);
    const copy = path.join(staging, 'entry');
    copyDiagnostic(source, copy);
    fs.renameSync(copy, destination);
    fs.rmSync(source, { recursive: true });
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

export function preserveAuditArtifacts({ workDir, auditDir }: { workDir: string; auditDir?: string }): void {
  if (auditDir) {
    if (fs.existsSync(auditDir)) {
      try {
        chmodPublicArtifacts(auditDir);
        logger.info(`Audit artifacts available at: ${auditDir}`);
      } catch (error) {
        if (isBenignArtifactPermissionError(error)) {
          logger.debug(
            `Could not fix audit dir permissions as non-root user. Permission repair was denied for ${auditDir}; ` +
              'this is expected on restricted runners and rootless repair will be attempted.',
          );
        } else {
          logger.warn('Could not fix audit dir permissions as non-root user; rootless repair will be attempted:', error);
        }
      }
    }
  } else {
    const defaultAuditDir = path.join(workDir, 'audit');
    const auditDestination = preservedArtifactDirectory(workDir, 'awf-audit');
    if (fs.existsSync(defaultAuditDir) && fs.readdirSync(defaultAuditDir).length > 0) {
      try {
        fs.renameSync(defaultAuditDir, auditDestination);
        chmodPublicArtifacts(auditDestination);
        logger.info(`Audit artifacts preserved at: ${auditDestination}`);
      } catch (error) {
        logger.debug('Could not preserve audit artifacts:', error);
      }
    }
  }

  const diagnosticsDir = path.join(workDir, 'diagnostics');
  if (fs.existsSync(diagnosticsDir) && fs.readdirSync(diagnosticsDir).length > 0) {
    if (auditDir) {
      const auditDiagnosticsDir = path.join(auditDir, 'diagnostics');
      try {
        fs.mkdirSync(auditDiagnosticsDir, { recursive: true });
        let failed = false;
        for (const file of fs.readdirSync(diagnosticsDir)) {
          try {
            moveDiagnostic(path.join(diagnosticsDir, file), path.join(auditDiagnosticsDir, file));
          } catch (error) {
            failed = true;
            logger.warn(`Could not move diagnostic ${file} to audit dir:`, error);
          }
        }
        chmodPublicArtifacts(auditDiagnosticsDir);
        if (!failed) logger.info(`Diagnostic logs available at: ${auditDiagnosticsDir}`);
      } catch (error) {
        logger.warn('Could not move diagnostics to audit dir:', error);
      }
    } else {
      const diagnosticsDestination = preservedArtifactDirectory(workDir, 'awf-diagnostics');
      try {
        fs.mkdirSync(diagnosticsDestination, { recursive: true });
        for (const file of fs.readdirSync(diagnosticsDir)) {
          fs.renameSync(path.join(diagnosticsDir, file), path.join(diagnosticsDestination, file));
        }
        chmodPublicArtifacts(diagnosticsDestination);
        logger.info(`Diagnostic logs preserved at: ${diagnosticsDestination}`);
      } catch (error) {
        logger.debug('Could not preserve diagnostic logs:', error);
      }
    }
  }
}
