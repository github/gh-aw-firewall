import type { AwfFileConfig } from '../config-file';
import { toStringIfDefined } from './helpers';

export function mapRateLimitingConfig(config: AwfFileConfig['rateLimiting']): Record<string, unknown> {
  return {
    // CLI has a negated flag (--no-rate-limit). Only explicit false maps to that flag.
    rateLimit: config?.enabled === false ? false : undefined,
    rateLimitRpm: toStringIfDefined(config?.requestsPerMinute),
    rateLimitRph: toStringIfDefined(config?.requestsPerHour),
    rateLimitBytesPm: toStringIfDefined(config?.bytesPerMinute),
    maxGithubApiPointsRest: config?.maxGithubApiPointsRest,
    maxGithubApiPointsGraphql: config?.maxGithubApiPointsGraphql,
    maxNumToolCalls: config?.maxNumToolCalls,
  };
}
