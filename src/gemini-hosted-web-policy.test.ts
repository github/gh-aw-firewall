import { loadAwfFileConfig } from './config-file';
import { mapAwfFileConfigToCliOptions } from './config-mapper';
import { normalizeGeminiHostedWebPolicy } from './gemini-hosted-web-policy';
import { validateWithSchema } from './schema-validator';
import { testHelpers } from './services/api-proxy-env-config';
import { WrapperConfig } from './types';

describe('apiProxy.hostedWeb.gemini', () => {
  const env = (config: Partial<WrapperConfig>) =>
    testHelpers.buildModelPolicyEnv(config as WrapperConfig);

  it.each([
    { enabled: false },
    { enabled: true, allowedDomains: ['docs.github.com'], maxUses: 3 },
    { enabled: true, blockedDomains: ['untrusted.example'] },
  ])('validates, loads, maps and serializes %j', policy => {
    const config = { apiProxy: { hostedWeb: { gemini: policy } } };
    expect(validateWithSchema(config)).toEqual([]);
    const loaded = loadAwfFileConfig('-', () => JSON.stringify(config));
    const options = mapAwfFileConfigToCliOptions(loaded);
    expect(options.geminiHostedWeb).toEqual(policy);
    expect(JSON.parse(env(options as Partial<WrapperConfig>).AWF_GEMINI_HOSTED_WEB_POLICY))
      .toEqual(normalizeGeminiHostedWebPolicy(policy));
  });

  it('loads the same policy from YAML stdin', () => {
    const loaded = loadAwfFileConfig('-', () =>
      'apiProxy:\n  hostedWeb:\n    gemini:\n      enabled: true\n      blockedDomains:\n        - untrusted.example\n');
    expect(mapAwfFileConfigToCliOptions(loaded).geminiHostedWeb)
      .toEqual({ enabled: true, blockedDomains: ['untrusted.example'] });
  });

  it.each([
    {},
    { enabled: true },
    { enabled: true, allowedDomains: [] },
    { enabled: true, allowedDomains: ['https://example.com'] },
    { enabled: true, allowedDomains: ['example.com'], blockedDomains: ['bad.example'] },
    { enabled: false, blockedDomains: ['bad.example'] },
    { enabled: true, blockedDomains: ['example.com'], maxUses: 0 },
    { enabled: false, unrestricted: true },
  ])('rejects invalid config %j before startup', policy => {
    expect(validateWithSchema({ apiProxy: { hostedWeb: { gemini: policy } } }).length).toBeGreaterThan(0);
    expect(() => loadAwfFileConfig('-', () =>
      JSON.stringify({ apiProxy: { hostedWeb: { gemini: policy } } }))).toThrow(/stdin/);
  });

  it('defaults every provider independently to disabled without disclosing network domains', () => {
    const environment = env({
      allowedDomains: ['api.github.com'],
      sensitiveAllowedDomains: ['secret.internal.example'],
      claudeHostedWeb: { enabled: true, allowedDomains: ['docs.github.com'] },
    });
    for (const provider of ['CODEX', 'GEMINI']) {
      expect(JSON.parse(environment[`AWF_${provider}_HOSTED_WEB_POLICY`]))
        .toEqual({ enabled: false, mode: null, domains: [] });
    }
    expect(normalizeGeminiHostedWebPolicy(undefined)).toEqual({ enabled: false, mode: null, domains: [] });
    expect(environment.AWF_GEMINI_HOSTED_WEB_POLICY).not.toContain('secret.internal.example');
    expect(environment.AWF_GEMINI_HOSTED_WEB_POLICY).not.toContain('api.github.com');
  });

  it('normalizes domains and identifies invalid internal config', () => {
    expect(normalizeGeminiHostedWebPolicy({
      enabled: true, blockedDomains: ['Ads.Example', 'ads.example'],
    })).toEqual({ enabled: true, mode: 'block', domains: ['ads.example'] });
    expect(() => env({ geminiHostedWeb: { enabled: true } })).toThrow(/apiProxy\.hostedWeb\.gemini/);
  });
});
