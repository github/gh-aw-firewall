import { mapRateLimitingConfig } from './rate-limiting';

describe('mapRateLimitingConfig', () => {
  it('stringifies request and byte limits but preserves numeric budgets', () => {
    expect(mapRateLimitingConfig({
      enabled: false,
      requestsPerMinute: 0,
      requestsPerHour: 3600,
      bytesPerMinute: 1024,
      maxGithubApiPointsRest: 0,
      maxGithubApiPointsGraphql: 100,
      maxNumToolCalls: 25,
    })).toStrictEqual({
      rateLimit: false,
      rateLimitRpm: '0',
      rateLimitRph: '3600',
      rateLimitBytesPm: '1024',
      maxGithubApiPointsRest: 0,
      maxGithubApiPointsGraphql: 100,
      maxNumToolCalls: 25,
    });
  });

  it.each([true, undefined])('does not set the negated CLI flag for %s', (enabled) => {
    expect(mapRateLimitingConfig({ enabled })).toHaveProperty('rateLimit', undefined);
  });

  it.each([undefined, {}])('keeps missing limits undefined (%j)', (config) => {
    expect(mapRateLimitingConfig(config)).toStrictEqual({
      rateLimit: undefined,
      rateLimitRpm: undefined,
      rateLimitRph: undefined,
      rateLimitBytesPm: undefined,
      maxGithubApiPointsRest: undefined,
      maxGithubApiPointsGraphql: undefined,
      maxNumToolCalls: undefined,
    });
  });
});
