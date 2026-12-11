import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('../../logger', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('../../env-utils', () => ({
  ...jest.requireActual('../../env-utils'),
  getLowerCaseProcessEnvValue: jest.fn(),
}));

import { buildAnthropicCredentialEnv } from './anthropic-credential-env';
import type { WrapperConfig } from '../../types';
import { getLowerCaseProcessEnvValue } from '../../env-utils';

const mockGetLowerCaseProcessEnvValue = getLowerCaseProcessEnvValue as jest.MockedFunction<
  typeof getLowerCaseProcessEnvValue
>;

const baseConfig = {} as WrapperConfig;
const proxyIp = '172.30.0.30';

describe('buildAnthropicCredentialEnv', () => {
  beforeEach(() => {
    mockGetLowerCaseProcessEnvValue.mockReturnValue('');
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('returns empty object when no anthropic credentials configured', () => {
    const result = buildAnthropicCredentialEnv({ config: baseConfig, proxyIp });
    expect(result).toEqual({});
  });

  it('returns env additions when anthropicApiKey is set', () => {
    const config = { ...baseConfig, anthropicApiKey: 'sk-ant-real-key' } as WrapperConfig;
    const result = buildAnthropicCredentialEnv({ config, proxyIp });
    expect(result.ANTHROPIC_BASE_URL).toBe(`http://${proxyIp}:10001`);
    // Placeholder must pass Claude Code's sk-ant- prefix validation
    expect(result.ANTHROPIC_AUTH_TOKEN).toMatch(/^sk-ant-/);
    expect(result.CLAUDE_CODE_API_KEY_HELPER).toBe('/usr/local/bin/get-claude-key.sh');
  });

  it('returns env additions when auth type is github-oidc with anthropic provider', () => {
    mockGetLowerCaseProcessEnvValue.mockImplementation((key: string) => {
      if (key === 'AWF_AUTH_TYPE') return 'github-oidc';
      if (key === 'AWF_AUTH_PROVIDER') return 'anthropic';
      return '';
    });
    const result = buildAnthropicCredentialEnv({ config: baseConfig, proxyIp });
    expect(result.ANTHROPIC_BASE_URL).toContain(proxyIp);
    expect(result.ANTHROPIC_AUTH_TOKEN).toBeDefined();
  });

  it('returns empty object when auth type is github-oidc but provider is not anthropic', () => {
    mockGetLowerCaseProcessEnvValue.mockImplementation((key: string) => {
      if (key === 'AWF_AUTH_TYPE') return 'github-oidc';
      if (key === 'AWF_AUTH_PROVIDER') return 'openai';
      return '';
    });
    const result = buildAnthropicCredentialEnv({ config: baseConfig, proxyIp });
    expect(result).toEqual({});
  });

  describe('Azure GitHub OIDC', () => {
    beforeEach(() => {
      jest.replaceProperty(process, 'env', {});
    });
    afterEach(() => jest.restoreAllMocks());

    const config = {
      ...baseConfig,
      authType: 'github-oidc',
      authProvider: 'azure',
      authAzureTenantId: 'tenant',
      authAzureClientId: 'client',
      anthropicApiTarget: 'gateway.example.com',
    };

    it('sets only the sidecar URL, placeholder and key helper for Claude', () => {
      expect(buildAnthropicCredentialEnv({ config, proxyIp })).toEqual({
        ANTHROPIC_BASE_URL: `http://${proxyIp}:10001`,
        ANTHROPIC_AUTH_TOKEN: 'sk-ant-placeholder-key-for-credential-isolation',
        CLAUDE_CODE_API_KEY_HELPER: '/usr/local/bin/get-claude-key.sh',
      });
    });

    it('resolves Azure OIDC settings and Anthropic target supplied through --env, defaulting the provider to Azure', () => {
      const envConfig = {
        ...baseConfig,
        additionalEnv: {
          AWF_AUTH_TYPE: 'github-oidc',
          AWF_AUTH_AZURE_TENANT_ID: 'tenant',
          AWF_AUTH_AZURE_CLIENT_ID: 'client',
          ANTHROPIC_API_TARGET: 'gateway.example.com',
        },
      } as WrapperConfig;

      expect(buildAnthropicCredentialEnv({ config: envConfig, proxyIp }).ANTHROPIC_BASE_URL)
        .toBe(`http://${proxyIp}:10001`);
    });

    it('resolves Azure OIDC settings and Anthropic target supplied through an env-file', () => {
      const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-anthropic-env-'));
      const envFile = path.join(testDir, '.env');
      try {
        // eslint-disable-next-line security/detect-non-literal-fs-filename -- Test fixture path
        fs.writeFileSync(envFile, [
          'AWF_AUTH_TYPE=github-oidc',
          'AWF_AUTH_AZURE_TENANT_ID=tenant',
          'AWF_AUTH_AZURE_CLIENT_ID=client',
          'ANTHROPIC_API_TARGET=gateway.example.com',
        ].join('\n'));

        expect(buildAnthropicCredentialEnv({
          config: { ...baseConfig, envFile } as WrapperConfig,
          proxyIp,
        }).ANTHROPIC_BASE_URL).toBe(`http://${proxyIp}:10001`);
      } finally {
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    });

    it.each([
      { anthropicApiTarget: 'api.anthropic.com' },
      { openaiApiTarget: 'different.example.com' },
      { copilotProviderBaseUrl: 'https://different.example.com/openai' },
    ])('does not route Claude when the sidecar rejects Azure target binding: %o', override => {
      expect(buildAnthropicCredentialEnv({ config: { ...config, ...override }, proxyIp })).toEqual({});
    });

    it.each([
      { authType: 'static' },
      { authProvider: 'aws' },
      { authAzureTenantId: undefined },
      { authAzureClientId: undefined },
      { anthropicApiTarget: undefined },
    ])('does not route Claude with override %o', override => {
      expect(buildAnthropicCredentialEnv({ config: { ...config, ...override }, proxyIp })).toEqual({});
    });
  });

  it('ANTHROPIC_AUTH_TOKEN placeholder has sk-ant- prefix for Claude Code key-format validation', () => {
    const config = { ...baseConfig, anthropicApiKey: 'sk-ant-test' } as WrapperConfig;
    const result = buildAnthropicCredentialEnv({ config, proxyIp });
    expect(result.ANTHROPIC_AUTH_TOKEN).toMatch(/^sk-ant-/);
  });

  it('real anthropicApiKey is NOT present in agent env (credential isolation)', () => {
    const realKey = 'sk-ant-real-secret-key';
    const config = { ...baseConfig, anthropicApiKey: realKey } as WrapperConfig;
    const result = buildAnthropicCredentialEnv({ config, proxyIp });
    expect(Object.values(result)).not.toContain(realKey);
  });

  it('ANTHROPIC_API_KEY is NOT set in returned env (excluded for credential isolation)', () => {
    const config = { ...baseConfig, anthropicApiKey: 'sk-ant-test' } as WrapperConfig;
    const result = buildAnthropicCredentialEnv({ config, proxyIp });
    expect(result.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('routes to Anthropic port 10001 specifically', () => {
    const config = { ...baseConfig, anthropicApiKey: 'sk-ant-test' } as WrapperConfig;
    const result = buildAnthropicCredentialEnv({ config, proxyIp });
    expect(result.ANTHROPIC_BASE_URL).toMatch(/:10001$/);
  });
});
