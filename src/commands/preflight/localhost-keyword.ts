import { logger } from '../../logger';
import { processLocalhostKeyword } from '../../option-parsers';

/** Apply host-access defaults in place, preserving explicit port selections. */
export function applyLocalhostKeyword(
  options: Record<string, unknown>,
  allowedDomains: string[]
): ReturnType<typeof processLocalhostKeyword> {
  const result = processLocalhostKeyword(
    allowedDomains,
    (options.enableHostAccess as boolean) || false,
    options.allowHostPorts as string | undefined
  );
  if (!result.hostGatewayDetected) return result;

  if (result.shouldEnableHostAccess) {
    options.enableHostAccess = true;
    if (result.localhostDetected) {
      logger.warn('⚠️  Security warning: localhost keyword enables host access - agent can reach services on your machine');
      logger.info('ℹ️  localhost keyword detected - automatically enabling host access');
    }
  }

  if (result.defaultPorts) {
    options.allowHostPorts = result.defaultPorts;
    logger.info('ℹ️  localhost keyword detected - allowing common development ports (3000, 4200, 5173, 8080, etc.)');
    logger.info('   Use --allow-host-ports to customize the port list');
  }
  return result;
}
