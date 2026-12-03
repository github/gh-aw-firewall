import {
  HostedWebConfig,
  NormalizedHostedWebPolicy,
  normalizeHostedWebPolicy,
} from './hosted-web-policy';

export type GeminiHostedWebConfig = HostedWebConfig;

export function normalizeGeminiHostedWebPolicy(
  config: GeminiHostedWebConfig | undefined,
  source = 'config',
): NormalizedHostedWebPolicy {
  return normalizeHostedWebPolicy(config, 'gemini', source);
}
