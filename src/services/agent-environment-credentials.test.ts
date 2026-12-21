import fs from 'fs';
import path from 'path';

import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import {
  expectNoHostGitHubTokens,
  githubTokenEnvNames,
} from '../test-helpers/github-token-env.test-utils';
import { generateDockerCompose, WrapperConfig, baseConfig, mockNetworkConfig, useTempWorkDir, withEnv } from './service-test-setup.test-utils';

// Create mock functions (must remain per-file — jest.mock() is hoisted before imports)

// Mock execa module
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('../test-helpers/mock-execa.test-utils').execaMockFactory());

let mockConfig: WrapperConfig;

function expectOidcCredentialsScrubbed(config: WrapperConfig): void {
  withEnv({
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/abc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-oidc-token-value',
  }, () => {
    const result = generateDockerCompose(config, mockNetworkConfig);
    const env = result.services.agent.environment as Record<string, string>;
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
  });
}

describe('agent environment: credentials', () => {
  useTempWorkDir(
    baseConfig,
    (config) => {
      mockConfig = config;
    },
    () => mockConfig
  );

  it('should forward COPILOT_GITHUB_TOKEN when api-proxy is disabled', () => {
    withEnv({ COPILOT_GITHUB_TOKEN: 'ghp_test_token' }, () => {
      const configNoProxy = { ...mockConfig, enableApiProxy: false };
      const result = generateDockerCompose(configNoProxy, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;
      expect(env.COPILOT_GITHUB_TOKEN).toBe('ghp_test_token');
    });
  });

  it('should not forward COPILOT_PROVIDER_API_KEY to agent when api-proxy is enabled and key is configured', () => {
    const configWithProxy = {
      ...mockConfig,
      enableApiProxy: true,
      copilotProviderApiKey: 'sk-real-provider-key',
    };
    const proxyNetworkConfig = { ...mockNetworkConfig, proxyIp: '172.30.0.30' };
    const result = generateDockerCompose(configWithProxy, proxyNetworkConfig);
    const env = result.services.agent.environment as Record<string, string>;
    // Direct-BYOK mode auto-enables Copilot sidecar routing whenever a real
    // COPILOT_PROVIDER_API_KEY is configured. The agent env must contain the
    // placeholder, not the real key.
    expect(env.COPILOT_PROVIDER_API_KEY).toBe('ghu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(env.COPILOT_PROVIDER_API_KEY).not.toBe('sk-real-provider-key');
  });

  it('should mask COPILOT_PROVIDER_API_KEY supplied via additionalEnv (--env path)', () => {
    // When the user passes --env COPILOT_PROVIDER_API_KEY=<real-key>, the real key ends
    // up in config.additionalEnv. The credential-isolation logic must detect it there
    // (not only in config.copilotProviderApiKey) and replace it with the placeholder so
    // the real key never reaches the agent environment.
    const configWithEnv = {
      ...mockConfig,
      enableApiProxy: true,
      additionalEnv: { COPILOT_PROVIDER_API_KEY: 'sk-env-provider-key' },
    };
    const proxyNetworkConfig = { ...mockNetworkConfig, proxyIp: '172.30.0.30' };
    const result = generateDockerCompose(configWithEnv, proxyNetworkConfig);
    const env = result.services.agent.environment as Record<string, string>;
    expect(env.COPILOT_PROVIDER_API_KEY).toBe('ghu_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
    expect(env.COPILOT_PROVIDER_API_KEY).not.toBe('sk-env-provider-key');
  });

  it('should forward AWF_ONE_SHOT_TOKEN_DEBUG when set', () => {
    withEnv({ AWF_ONE_SHOT_TOKEN_DEBUG: '1' }, () => {
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;
      expect(env.AWF_ONE_SHOT_TOKEN_DEBUG).toBe('1');
    });
  });

  it('should include ANTHROPIC_AUTH_TOKEN in AWF_ONE_SHOT_TOKENS', () => {
    const result = generateDockerCompose(mockConfig, mockNetworkConfig);
    const env = result.services.agent.environment as Record<string, string>;

    expect(env.AWF_ONE_SHOT_TOKENS).toContain('ANTHROPIC_AUTH_TOKEN');
  });

  it('should include ADO_MCP_AUTH_TOKEN in AWF_ONE_SHOT_TOKENS', () => {
    const result = generateDockerCompose(mockConfig, mockNetworkConfig);
    const env = result.services.agent.environment as Record<string, string>;

    expect(env.AWF_ONE_SHOT_TOKENS).toContain('ADO_MCP_AUTH_TOKEN');
  });

  it('should pass through GITHUB_TOKEN when present in environment', () => {
    withEnv({ GITHUB_TOKEN: 'ghp_testtoken123' }, () => {
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;
      expect(env.GITHUB_TOKEN).toBe('ghp_testtoken123');
    });
  });

  it('should not pass through GITHUB_TOKEN when not in environment', () => {
    withEnv({ GITHUB_TOKEN: undefined }, () => {
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;
      expect(env.GITHUB_TOKEN).toBeUndefined();
    });
  });

  it('should block GITHUB_TOKEN via additionalEnv when enableApiProxy is true', () => {
    const configWithProxy = {
      ...mockConfig,
      enableApiProxy: true,
      additionalEnv: { GITHUB_TOKEN: 'ghp_real_secret_token_12345' },
    };
    const proxyNetworkConfig = { ...mockNetworkConfig, proxyIp: '172.30.0.30' };
    const result = generateDockerCompose(configWithProxy, proxyNetworkConfig);
    const env = result.services.agent.environment as Record<string, string>;
    expect(env.GITHUB_TOKEN).not.toBe('ghp_real_secret_token_12345');
  });

  it('should block GH_TOKEN via additionalEnv when enableApiProxy is true', () => {
    const configWithProxy = {
      ...mockConfig,
      enableApiProxy: true,
      additionalEnv: { GH_TOKEN: 'ghp_real_secret_token_12345' },
    };
    const proxyNetworkConfig = { ...mockNetworkConfig, proxyIp: '172.30.0.30' };
    const result = generateDockerCompose(configWithProxy, proxyNetworkConfig);
    const env = result.services.agent.environment as Record<string, string>;
    expect(env.GH_TOKEN).not.toBe('ghp_real_secret_token_12345');
  });

  it('should never pass Actions OIDC minting variables to the agent', () => {
    expectOidcCredentialsScrubbed(mockConfig);
  });

  it('should exclude Actions OIDC minting variables from --env-all', () => {
    expectOidcCredentialsScrubbed({ ...mockConfig, envAll: true });
  });

  it('should reject explicit Actions OIDC minting variables in additionalEnv', () => {
    const result = generateDockerCompose({
      ...mockConfig,
      additionalEnv: {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/abc',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-oidc-token-value',
      },
    }, mockNetworkConfig);
    const env = result.services.agent.environment as Record<string, string>;
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
  });

  it('should exclude Actions OIDC minting variables from env files', () => {
    const envFile = path.join(mockConfig.workDir, 'oidc.env');
    fs.writeFileSync(envFile, [
      'ACTIONS_ID_TOKEN_REQUEST_URL=https://token.actions.githubusercontent.com/abc',
      'ACTIONS_ID_TOKEN_REQUEST_TOKEN=test-oidc-token-value',
    ].join('\n'));

    const result = generateDockerCompose({ ...mockConfig, envFile }, mockNetworkConfig);
    const env = result.services.agent.environment as Record<string, string>;
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
    expect(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
  });

  it('keeps Databricks auth from env files in the sidecar and selects only explicit keyless adapters', () => {
    const workspace = 'workspace.cloud.databricks.com';
    const envFile = path.join(mockConfig.workDir, 'databricks.env');
    const settings = {
      AWF_AUTH_TYPE: 'github-oidc',
      AWF_AUTH_PROVIDER: 'databricks',
      AWF_AUTH_DATABRICKS_HOST: `https://${workspace}`,
      AWF_AUTH_DATABRICKS_CLIENT_ID: 'file-client',
      AWF_AUTH_OIDC_AUDIENCE: 'file-audience',
      AWF_OPENAI_AUTH_HEADER: 'Authorization',
      AWF_OPENAI_AUTH_SCHEME: 'Bearer',
      AWF_ANTHROPIC_AUTH_HEADER: 'Authorization',
      AWF_ANTHROPIC_AUTH_SCHEME: 'Bearer',
    };
    fs.writeFileSync(envFile, [
      ...Object.entries(settings).map(([name, value]) => `${name}=${value}`),
      `OPENAI_API_TARGET=${workspace}`,
      `ANTHROPIC_API_TARGET=${workspace}`,
    ].join('\n'));
    const result = generateDockerCompose(
      { ...mockConfig, enableApiProxy: true, envFile },
      { ...mockNetworkConfig, proxyIp: '172.30.0.30' },
    );
    const agent = result.services.agent.environment as Record<string, string>;
    const sidecar = result.services['api-proxy'].environment as Record<string, string>;
    expect(sidecar).toMatchObject(settings);
    for (const name of Object.keys(settings)) expect(agent[name]).toBeUndefined();
    expect(agent.OPENAI_BASE_URL).toBe('http://172.30.0.30:10000');
    expect(agent.ANTHROPIC_BASE_URL).toBe('http://172.30.0.30:10001');
    expect(agent.OPENAI_API_KEY).toBe('sk-placeholder-for-api-proxy');
    expect(agent.ANTHROPIC_AUTH_TOKEN).toMatch(/^sk-ant-placeholder/);
    expect(sidecar.OPENAI_API_KEY).toBeUndefined();
    expect(sidecar.ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('should never pass ACTIONS_RUNTIME_TOKEN to agent container', () => {
    withEnv({ ACTIONS_RUNTIME_TOKEN: 'test-runtime-token-value' }, () => {
      // Should not be passed in default mode
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;
      expect(env.ACTIONS_RUNTIME_TOKEN).toBeUndefined();
    });
  });

  it('should never pass ACTIONS_RESULTS_URL to agent container', () => {
    withEnv({ ACTIONS_RESULTS_URL: 'https://results-receiver.actions.githubusercontent.com/' }, () => {
      // Should not be passed in default mode
      const result = generateDockerCompose(mockConfig, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;
      expect(env.ACTIONS_RESULTS_URL).toBeUndefined();
    });
  });

  it('should exclude ACTIONS_RUNTIME_TOKEN from env-all passthrough', () => {
    withEnv({ ACTIONS_RUNTIME_TOKEN: 'test-runtime-token-value' }, () => {
      const configWithEnvAll = { ...mockConfig, envAll: true };
      const result = generateDockerCompose(configWithEnvAll, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;
      expect(env.ACTIONS_RUNTIME_TOKEN).toBeUndefined();
    });
  });

  it('should exclude ACTIONS_RESULTS_URL from env-all passthrough', () => {
    withEnv({ ACTIONS_RESULTS_URL: 'https://results-receiver.actions.githubusercontent.com/' }, () => {
      const configWithEnvAll = { ...mockConfig, envAll: true };
      const result = generateDockerCompose(configWithEnvAll, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;
      expect(env.ACTIONS_RESULTS_URL).toBeUndefined();
    });
  });

  it('should exclude GITHUB_TOKEN from env-all passthrough when specified in excludeEnv', () => {
    withEnv({ GITHUB_TOKEN: 'ghp_test_token' }, () => {
      const configWithExcludeEnv = { ...mockConfig, envAll: true, excludeEnv: ['GITHUB_TOKEN'] };
      const result = generateDockerCompose(configWithExcludeEnv, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;

      // GITHUB_TOKEN should be excluded from the env-all passthrough
      expect(env.GITHUB_TOKEN).toBeUndefined();
    });
  });

  it('should keep host GitHub tokens out of the primary container when enclaves are enabled', () => {
    const names = githubTokenEnvNames();
    withEnv({
      GH_TOKEN: 'host-gh-token',
      GITHUB_TOKEN: 'host-github-token',
      GITHUB_PERSONAL_ACCESS_TOKEN: 'host-pat',
    }, () => {
      const configWithEnclaves = {
        ...mockConfig,
        enableApiProxy: false,
        envAll: true,
        enclaves: normalizeEnclavesConfig([
          { script: {}, repos: [{ repo: 'github/gh-aw-firewall', sensitivity: 'public' }] },
        ]),
      };
      const result = generateDockerCompose(configWithEnclaves, mockNetworkConfig);
      const env = result.services.agent.environment as Record<string, string>;

      expectNoHostGitHubTokens(env, names);
    });
  });

  it('should fail closed when a host GitHub token is copied to another environment variable', () => {
    withEnv({ GITHUB_PAT: 'host-gh-token-value' }, () => {
      const configWithTokenAlias = {
        ...mockConfig,
        enableApiProxy: false,
        additionalEnv: { STAGING_TOKEN_COPY: 'host-gh-token-value' },
        enclaves: normalizeEnclavesConfig([
          { script: {}, repos: [{ repo: 'github/gh-aw-firewall', sensitivity: 'public' }] },
        ]),
      };

      expect(() => generateDockerCompose(configWithTokenAlias, mockNetworkConfig))
        .toThrow(/host GitHub token through agent sandbox variable STAGING_TOKEN_COPY/);
    });
  });

  describe('OTEL environment variable forwarding', () => {
    const otelVars: Record<string, string> = {
      OTEL_SERVICE_NAME: 'my-service',
      OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com:4318',
      OTEL_EXPORTER_OTLP_HEADERS: 'Authorization=Bearer secret-token',
      OTEL_EXPORTER_OTLP_TRACES_HEADERS: 'Authorization=Bearer traces-token',
      OTEL_EXPORTER_OTLP_METRICS_HEADERS: 'Authorization=Bearer metrics-token',
      OTEL_EXPORTER_OTLP_LOGS_HEADERS: 'Authorization=Bearer logs-token',
      OTEL_RESOURCE_ATTRIBUTES: 'host.name=runner01',
      OTEL_SDK_DISABLED: 'false',
    };

    it('should auto-forward OTEL_* variables in default (non-env-all) mode', () => {
      const result = withEnv(otelVars, () => generateDockerCompose(mockConfig, mockNetworkConfig));
      const env = result.services.agent.environment as Record<string, string>;

      expect(env.OTEL_SERVICE_NAME).toBe('my-service');
      expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://otel.example.com:4318');
      expect(env.OTEL_EXPORTER_OTLP_HEADERS).toBe('Authorization=Bearer secret-token');
      expect(env.OTEL_EXPORTER_OTLP_TRACES_HEADERS).toBe('Authorization=Bearer traces-token');
      expect(env.OTEL_EXPORTER_OTLP_METRICS_HEADERS).toBe('Authorization=Bearer metrics-token');
      expect(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS).toBe('Authorization=Bearer logs-token');
      expect(env.OTEL_RESOURCE_ATTRIBUTES).toBe('host.name=runner01');
      expect(env.OTEL_SDK_DISABLED).toBe('false');
    });

    it('should not forward OTEL_* variables when not set in host environment', () => {
      const unset = Object.fromEntries(Object.keys(otelVars).map(key => [key, undefined]));
      const result = withEnv(unset, () => generateDockerCompose(mockConfig, mockNetworkConfig));
      const env = result.services.agent.environment as Record<string, string>;

      for (const key of Object.keys(otelVars)) {
        expect(env[key]).toBeUndefined();
      }
    });

    it('should include OTEL header vars in AWF_ONE_SHOT_TOKENS', () => {
      const result = withEnv(otelVars, () => generateDockerCompose(mockConfig, mockNetworkConfig));
      const env = result.services.agent.environment as Record<string, string>;
      const oneShot = env.AWF_ONE_SHOT_TOKENS ?? '';

      expect(oneShot).toContain('OTEL_EXPORTER_OTLP_HEADERS');
      expect(oneShot).toContain('OTEL_EXPORTER_OTLP_TRACES_HEADERS');
      expect(oneShot).toContain('OTEL_EXPORTER_OTLP_METRICS_HEADERS');
      expect(oneShot).toContain('OTEL_EXPORTER_OTLP_LOGS_HEADERS');
    });
  });

  describe('COPILOT_OTEL_FILE_EXPORTER_PATH forwarding', () => {
    it('should forward COPILOT_OTEL_FILE_EXPORTER_PATH when set', () => {
      withEnv({ COPILOT_OTEL_FILE_EXPORTER_PATH: '/tmp/otel-spans.json' }, () => {
        const result = generateDockerCompose(mockConfig, mockNetworkConfig);
        const env = result.services.agent.environment as Record<string, string>;
        expect(env.COPILOT_OTEL_FILE_EXPORTER_PATH).toBe('/tmp/otel-spans.json');
      });
    });

    it('should not set COPILOT_OTEL_FILE_EXPORTER_PATH when not in host environment', () => {
      withEnv({ COPILOT_OTEL_FILE_EXPORTER_PATH: undefined }, () => {
        const result = generateDockerCompose(mockConfig, mockNetworkConfig);
        const env = result.services.agent.environment as Record<string, string>;
        expect(env.COPILOT_OTEL_FILE_EXPORTER_PATH).toBeUndefined();
      });
    });
  });
});
