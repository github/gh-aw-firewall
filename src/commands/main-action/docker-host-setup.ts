import type { WrapperConfig } from '../../types';
import { logger } from '../../logger';
import { setAwfDockerHost } from '../../docker-manager';
import { privateSocketDockerHost } from '../../private-host-sockets';
import { probeSplitFilesystem } from '../../dind-probe';
import { runDindBootstrap } from '../../dind-bootstrap';
import { resolveSelfHostedMicrovmDockerHost } from '../../microvm/self-hosted-runner';
import { setAwfDockerBinary } from '../../docker-host';
import { resolveTrustedNvxHostTool } from '../../nvx/preflight';

export async function setupDockerHost(config: WrapperConfig): Promise<void> {
  // Apply --docker-host override for AWF's own container operations.
  // This must be called before startContainers/stopContainers/runAgentCommand.
  setAwfDockerBinary(undefined);
  const selfHostedDockerHost = resolveSelfHostedMicrovmDockerHost(config);
  if (selfHostedDockerHost && config.containerRuntime === 'nvx') {
    setAwfDockerBinary(await resolveTrustedNvxHostTool('docker'));
  }
  setAwfDockerHost(privateSocketDockerHost(config) ?? selfHostedDockerHost ?? config.awfDockerHost);
  if (selfHostedDockerHost && config.dockerHostPathPrefix) {
    throw new Error('Self-hosted microVM runtimes do not support a split runner/Docker filesystem');
  }

  // Auto-detect split filesystem in DinD environments when no explicit prefix is set.
  // This probe runs a lightweight container to check if the daemon can see runner paths.
  if (!config.dockerHostPathPrefix) {
    const probeResult = config.skipPull
      ? await probeSplitFilesystem(config.workDir, { skipPull: true })
      : await probeSplitFilesystem(config.workDir);
    if (selfHostedDockerHost) {
      if (probeResult.splitDetected || probeResult.prefix) {
        throw new Error('Self-hosted microVM runtimes do not support a split runner/Docker filesystem');
      }
      if (probeResult.inconclusive) {
        throw new Error('Self-hosted microVM runtimes could not verify the shared runner/Docker filesystem');
      }
      return;
    }
    if (probeResult.prefix) {
      config.dockerHostPathPrefix = probeResult.prefix;
      logger.info(`Auto-applied --docker-host-path-prefix ${probeResult.prefix} (DinD split filesystem detected)`);
    } else if (probeResult.splitDetected) {
      logger.warn(
        '⚠️  Split runner/daemon filesystem detected but no known prefix worked. ' +
        'Set --docker-host-path-prefix manually if bind mounts fail.',
      );
    }

    await runDindBootstrap(config);
  }
}
