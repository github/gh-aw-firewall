import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../logger';
import { isBenignArtifactPermissionError } from '../artifact-permissions';
import { chmodPublicArtifacts } from '../artifact-public-permissions';
import { preservedArtifactDirectory } from '../log-paths';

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
        for (const file of fs.readdirSync(diagnosticsDir)) {
          fs.renameSync(path.join(diagnosticsDir, file), path.join(auditDiagnosticsDir, file));
        }
        chmodPublicArtifacts(auditDiagnosticsDir);
        logger.info(`Diagnostic logs available at: ${auditDiagnosticsDir}`);
      } catch (error) {
        logger.debug('Could not move diagnostics to audit dir:', error);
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
