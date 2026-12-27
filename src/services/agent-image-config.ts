import * as path from 'path';
import { ACT_PRESET_BASE_IMAGE, getSafeHostUid, getSafeHostGid } from '../host-identity';
import { agentImageRole, resolveRuntimeImage } from '../image-resolver';
import { logger } from '../logger';
import type { WrapperConfig } from '../types';
import type { ImageBuildConfig } from './squid-service';

/**
 * Resolves the image or build configuration for the agent container.
 *
 * Priority: GHCR preset images > local build (when requested or non-preset) > custom image passthrough
 *
 * Returns either an image reference or a local build definition.
 */
export function resolveAgentImageConfig(
  config: WrapperConfig,
  imageConfig: ImageBuildConfig,
): { image: string } | { build: { context: string; dockerfile: string; args?: Record<string, string> } } {
  const { useGHCR, registry, parsedTag, projectRoot } = imageConfig;
  const agentImage = config.agentImage || 'default';
  const isPreset = agentImage === 'default' || agentImage === 'act';

  if (useGHCR && isPreset && !config.buildLocal) {
    // The GHCR images already have the necessary setup for chroot mode
    const image = resolveRuntimeImage(config, agentImageRole(agentImage), registry, parsedTag);
    logger.debug(`Using GHCR image ${image}`);
    return { image };
  }

  if (config.buildLocal || !isPreset) {
    // Build locally when:
    // 1. --build-local is explicitly specified, OR
    // 2. A custom (non-preset) image is specified
    const buildArgs: Record<string, string> = {
      USER_UID: getSafeHostUid(),
      USER_GID: getSafeHostGid(),
    };

    // Always use the full Dockerfile for feature parity with GHCR release images.
    // Previously chroot mode used Dockerfile.minimal for smaller image size,
    // but this caused missing packages (e.g., iproute2/net-tools) that
    // setup-iptables.sh depends on for network gateway detection.
    const dockerfile = 'Dockerfile';

    // For custom images (not presets), pass as BASE_IMAGE build arg
    // For 'act' preset with --build-local, use the act base image
    if (!isPreset) {
      buildArgs.BASE_IMAGE = agentImage;
    } else if (agentImage === 'act') {
      // When building locally with 'act' preset, use the catthehacker act image
      buildArgs.BASE_IMAGE = ACT_PRESET_BASE_IMAGE;
    }
    // For 'default' preset with --build-local, use the Dockerfile's default (ubuntu:22.04)

    return {
      build: {
        context: path.join(projectRoot, 'containers/agent'),
        dockerfile,
        args: buildArgs,
      },
    };
  }

  // Custom image specified without --build-local
  // Use the image directly (user is responsible for ensuring compatibility)
  return { image: agentImage };
}
