import * as os from 'os';
import * as path from 'path';
import { logger } from '../../logger';
import { stopContainers, cleanup } from '../../docker-manager';
import { cleanupHostIptables } from '../../host-iptables';
import { resolveRouterLogsDir } from '../../routing/router-log-capture';
import { publishFinalResolvedConfig } from '../../resolved-config-artifact';
import { teardownEnclaves } from '../../enclave/manager';
import type { WrapperConfig } from '../../types';
import { getResolvedConfigSnapshot } from '../main-action-audit';
import { hasSessionArtifactCollection, publishSessionArtifactPath, writeSessionArtifact } from '../../session-artifact';

export async function teardownInfrastructure(
  config: WrapperConfig,
  containersStarted: boolean,
  getHostIptablesSetup: () => boolean,
  publishResolvedConfig: boolean,
  onBeforeSessionLockRelease?: () => void,
): Promise<void> {
  if (containersStarted) {
    await stopContainers(config.workDir, config.keepContainers, {
      routerLogsDir: resolveRouterLogsDir(config),
      networkIsolation: config.networkIsolation,
      topologyAttach: config.topologyAttach,
    });
  }

  if (getHostIptablesSetup() && !config.keepContainers) {
    await cleanupHostIptables();
  }

  // Stop host outcome writes before releasing the shared log-directory lock.
  onBeforeSessionLockRelease?.();
  // Sidecars have flushed; do not collect when startup never established a baseline.
  if (hasSessionArtifactCollection(config)) writeSessionArtifact(config);

  // Remove any probe container still labelled with this run and restore
  // write permissions on the immutable seeds. Must run before the generic
  // work-directory cleanup: `rm -rf` cannot unlink entries inside a
  // directory whose write bit was stripped during staging.
  await teardownEnclaves(config);

  if (!config.keepContainers) {
    await cleanup(
      config.workDir,
      false,
      config.proxyLogsDir,
      config.auditDir,
      config.sessionStateDir,
      config.dockerHostPathPrefix,
      config.imageRegistry,
      config.imageTag,
      config.agentImage,
      config.images,
      config.tokenLogDir,
    );
    const resolvedConfigSnapshot = getResolvedConfigSnapshot(config);
    if (publishResolvedConfig && resolvedConfigSnapshot !== undefined) {
      const finalAuditDir = config.auditDir ||
        path.join(os.tmpdir(), `awf-audit-${path.basename(config.workDir).replace('awf-', '')}`);
      try {
        publishFinalResolvedConfig(finalAuditDir, resolvedConfigSnapshot);
      } catch (error) {
        logger.warn('Failed to publish finalized resolved config artifact:', error);
      }
    }
    // Note: We don't remove the firewall network here since it can be reused
    // across multiple runs. Cleanup script will handle removal if needed.
  } else {
    logger.info(`Configuration files preserved at: ${config.workDir}`);
    logger.info(`Agent logs available at: ${config.workDir}/agent-logs/`);
    logger.info(`Squid logs available at: ${config.workDir}/squid-logs/`);
    logger.info(`Host iptables rules preserved (--keep-containers enabled)`);
  }
  publishSessionArtifactPath(config);
}
