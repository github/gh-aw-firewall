import * as fs from 'fs';
import * as path from 'path';
import { logger } from './logger';
import { preservedArtifactDirectory } from './log-paths';
import type { ImageManifestConfig } from './image-resolver';
import { cleanupSslKeyMaterial, unmountSslTmpfs } from './ssl-bump';
import {
  preserveCleanupArtifacts,
  removeWorkDirectories,
} from './artifact-preservation';

export { collectDiagnosticLogs } from './diagnostic-collector';
export { runComposeDown, stopContainers } from './container-stop';
export { preserveIptablesAudit } from './artifact-preservation';

export async function cleanup(
  workDir: string,
  keepFiles: boolean,
  proxyLogsDir?: string,
  auditDir?: string,
  sessionStateDir?: string,
  dockerHostPathPrefix?: string,
  imageRegistry?: string,
  imageTag?: string,
  agentImage?: string,
  images?: ImageManifestConfig['images'],
  tokenLogDir?: string,
  onApiProxyLogsPreserved?: (apiProxyLogsDir: string) => void,
): Promise<void> {
  if (keepFiles) {
    logger.debug(`Keeping temporary files in: ${workDir}`);
    return;
  }

  logger.debug('Cleaning up temporary files...');
  try {
    if (!fs.existsSync(workDir)) {
      return;
    }

    preserveCleanupArtifacts(workDir, {
      proxyLogsDir,
      tokenLogDir,
      auditDir,
      sessionStateDir,
      dockerHostPathPrefix,
      imageRegistry,
      imageTag,
      agentImage,
      images,
    });
    if (!proxyLogsDir) {
      const preservedApiProxyLogs = preservedArtifactDirectory(workDir, 'api-proxy-logs');
      if (fs.existsSync(preservedApiProxyLogs)) {
        onApiProxyLogsPreserved?.(preservedApiProxyLogs);
      }
    }

    cleanupSslKeyMaterial(workDir);

    const sslDir = path.join(workDir, 'ssl');
    if (fs.existsSync(sslDir)) {
      await unmountSslTmpfs(sslDir);
    }

    removeWorkDirectories(workDir, {
      dockerHostPathPrefix,
      imageRegistry,
      imageTag,
      agentImage,
      images,
    });
    logger.debug('Temporary files cleaned up');
  } catch (error) {
    logger.warn('Failed to clean up temporary files:', error);
  }
}
