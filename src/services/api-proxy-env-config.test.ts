import { baseConfig } from '../test-helpers/docker-test-fixtures.test-utils';
import { saveAndClearOidcEnvironment } from './api-proxy-service.test-utils';
import {
  testHelpers,
  buildApiProxyBaseEnv,
} from './api-proxy-env-config';
import { buildProviderTargetEnv } from './api-proxy-env-config';
import { buildAgentEnvironment } from './agent-environment/environment-builder';
import { buildAgentCredentialEnv } from './api-proxy-credential-env';
import { buildOpenAiCredentialEnv } from './credentials/openai-credential-env';
import { buildAnthropicCredentialEnv } from './credentials/anthropic-credential-env';
import { OIDC_AUTH_ENV_VARS } from '../api-proxy-env-constants';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('../test-helpers/mock-execa.test-utils').execaMockFactory());

const {
  buildCredentialEnv,
  buildProviderRoutingEnv,
  buildProxyRoutingEnv,
  buildOtelEnv,
  buildRateLimitEnv,
  buildModelPolicyEnv,
  buildOidcEnv,
  resolveApiProxyShutdownTimeoutMs,
} = testHelpers;

const networkConfig = {
  subnet: '172.30.0.0/24',
  squidIp: '172.30.0.10',
  agentIp: '172.30.0.20',
  proxyIp: '172.30.0.30',
};

describe('Databricks keyless routing and sidecar-only auth', () => {
  const workspace = 'workspace.cloud.databricks.com';
  const config = {
    ...baseConfig,
    workDir: process.cwd(),
    enableApiProxy: true,
    authType: 'github-oidc',
    authProvider: 'databricks',
    authDatabricksHost: `https://${workspace}`,
    authOidcAudience: 'workspace-audience',
  };
  const envKeys = [
    ...OIDC_AUTH_ENV_VARS,
    'OPENAI_API_TARGET', 'OPENAI_API_BASE_PATH', 'ANTHROPIC_API_TARGET', 'OPENAI_ENDPOINT_OVERRIDE', 'OPENAI_BASE_URL_ENV',
    'DATABRICKS_BASE_URL_TEST', 'AWF_OPENAI_AUTH_HEADER', 'AWF_OPENAI_AUTH_SCHEME',
    'AWF_ANTHROPIC_AUTH_HEADER', 'AWF_ANTHROPIC_AUTH_SCHEME', 'AWF_AUTH_ANTHROPIC_TOKEN_URL',
    'ACTIONS_ID_TOKEN_REQUEST_URL', 'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
    'COPILOT_PROVIDER_TYPE', 'COPILOT_PROVIDER_BASE_URL', 'AWF_AUTH_PRIVATE_EXTENSION',
    'COPILOT_API_TARGET', 'GEMINI_API_TARGET', 'VERTEX_API_TARGET',
  ];
  let saved: Record<string, string | undefined>;
  beforeEach(() => {
    saved = {};
    for (const name of envKeys) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const name of envKeys) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });

  it('routes only explicitly selected adapters with placeholders and no static keys', () => {
    const openaiConfig = { ...config, openaiApiTarget: workspace, openaiApiBasePath: '/serving-endpoints' };
    const openai = buildOpenAiCredentialEnv({ config: openaiConfig, proxyIp: networkConfig.proxyIp });
    expect(openai.OPENAI_BASE_URL).toBe('http://172.30.0.30:10000');
    expect(openai.OPENAI_API_KEY).toBe('sk-placeholder-for-api-proxy');
    expect(openai.CODEX_API_KEY).toBe('sk-placeholder-for-api-proxy');
    expect(buildAnthropicCredentialEnv({ config: openaiConfig, proxyIp: networkConfig.proxyIp })).toEqual({});

    const anthropicConfig = { ...config, anthropicApiTarget: workspace, anthropicApiBasePath: '/serving-endpoints/claude' };
    const anthropic = buildAnthropicCredentialEnv({ config: anthropicConfig, proxyIp: networkConfig.proxyIp });
    expect(anthropic.ANTHROPIC_BASE_URL).toBe('http://172.30.0.30:10001');
    expect(anthropic.ANTHROPIC_AUTH_TOKEN).toMatch(/^sk-ant-placeholder/);
    expect(anthropic.ANTHROPIC_API_KEY).toBeUndefined();
    expect(buildOpenAiCredentialEnv({ config: anthropicConfig, proxyIp: networkConfig.proxyIp })).toEqual({});
    expect(buildApiProxyBaseEnv(openaiConfig, networkConfig).OPENAI_API_KEY).toBeUndefined();
    expect(buildApiProxyBaseEnv(anthropicConfig, networkConfig).ANTHROPIC_API_KEY).toBeUndefined();
  });

  it('does not invent adapter targets from the workspace origin or Copilot Azure fallback', () => {
    const unselected = { ...config, copilotProviderType: 'azure', copilotProviderBaseUrl: `https://${workspace}` };
    expect(buildOpenAiCredentialEnv({ config: unselected, proxyIp: networkConfig.proxyIp })).toEqual({});
    expect(buildAnthropicCredentialEnv({ config, proxyIp: networkConfig.proxyIp })).toEqual({});
  });

  it('supports process-env targets and config.env targets with existing precedence', () => {
    process.env.OPENAI_API_TARGET = workspace;
    process.env.ANTHROPIC_API_TARGET = workspace;
    expect(buildOpenAiCredentialEnv({ config, proxyIp: networkConfig.proxyIp }).OPENAI_BASE_URL).toBeDefined();
    expect(buildAnthropicCredentialEnv({ config, proxyIp: networkConfig.proxyIp }).ANTHROPIC_BASE_URL).toBeDefined();
    delete process.env.OPENAI_API_TARGET;
    delete process.env.ANTHROPIC_API_TARGET;
    const envConfig = {
      ...baseConfig, workDir: process.cwd(), enableApiProxy: true,
      additionalEnv: {
        AWF_AUTH_TYPE: 'github-oidc',
        AWF_AUTH_PROVIDER: 'databricks',
        AWF_AUTH_DATABRICKS_HOST: config.authDatabricksHost,
        AWF_AUTH_OIDC_AUDIENCE: 'env-audience',
        OPENAI_API_TARGET: workspace,
        ANTHROPIC_API_TARGET: workspace,
      },
    };
    expect(buildOpenAiCredentialEnv({ config: envConfig, proxyIp: networkConfig.proxyIp }).OPENAI_BASE_URL).toBeDefined();
    expect(buildAnthropicCredentialEnv({ config: envConfig, proxyIp: networkConfig.proxyIp }).ANTHROPIC_BASE_URL).toBeDefined();
    process.env.OPENAI_API_TARGET = 'ignored-env.example.com';
    expect(buildProviderTargetEnv({ ...envConfig, openaiApiTarget: workspace }).OPENAI_API_TARGET).toBe(workspace);
  });

  it('supports secret baseUrlEnv paths and keeps the value out of the agent', () => {
    process.env.DATABRICKS_BASE_URL_TEST = `https://${workspace}/ai-gateway/openai`;
    const secretConfig = { ...config, openaiBaseUrlEnv: 'DATABRICKS_BASE_URL_TEST', envAll: true };
    const targets = buildProviderTargetEnv(secretConfig);
    expect(targets.OPENAI_API_BASE_PATH).toBe('/ai-gateway/openai');
    const environment = {
      ...buildAgentEnvironment({ config: secretConfig, networkConfig, dnsServers: ['8.8.8.8'] }),
      ...buildAgentCredentialEnv({ config: secretConfig, networkConfig }),
    };
    expect(environment.OPENAI_BASE_URL).toBe('http://172.30.0.30:10000');
    expect(environment.DATABRICKS_BASE_URL_TEST).toBeUndefined();
  });

  it('allows explicit endpoint override paths and matching workspace ports', () => {
    process.env.OPENAI_ENDPOINT_OVERRIDE = `https://${workspace}:8443/ai-gateway/openai`;
    const withPort = { ...config, authDatabricksHost: `https://${workspace}:8443/` };
    expect(buildOpenAiCredentialEnv({ config: withPort, proxyIp: networkConfig.proxyIp }).OPENAI_BASE_URL).toBeDefined();
  });

  it.each([
    'api.openai.com', 'api.anthropic.com', 'githubcopilot.com', 'api.githubcopilot.com',
    'copilot-api.enterprise.ghe.com', 'other.example.com', `${workspace}:8443`, `http://${workspace}`,
  ])(
    'rejects first-party, conflicting or insecure targets %s',
    (target) => {
      expect(() => buildProviderTargetEnv({ ...config, openaiApiTarget: target })).toThrow(/Databricks.*target/);
      expect(() => buildProviderTargetEnv({ ...config, anthropicApiTarget: target })).toThrow(/Databricks.*target/);
    },
  );

  it('does not reject an unused endpoint override shadowed by an explicit target', () => {
    process.env.OPENAI_ENDPOINT_OVERRIDE = 'https://other.example.com/v1';
    expect(buildProviderTargetEnv({ ...config, openaiApiTarget: workspace }).OPENAI_API_TARGET).toBe(workspace);
  });

  it('validates trusted-service targets after applying their overrides', () => {
    const trustedConfig = {
      ...config,
      openaiTrustedService: { endpoint: `https://${workspace}/gateway`, secretHeaders: {} },
    };
    expect(buildProviderTargetEnv(trustedConfig).OPENAI_API_TARGET).toBe(workspace);
    expect(() => buildProviderTargetEnv({
      ...trustedConfig,
      openaiTrustedService: { endpoint: 'https://other.example.com/gateway', secretHeaders: {} },
    })).toThrow(/Databricks.*target/);
  });

  it.each([
    'COPILOT_PROVIDER_BASE_URL', 'COPILOT_API_TARGET', 'GEMINI_API_TARGET', 'VERTEX_API_TARGET',
  ])('rejects a conflicting selected target %s', (name) => {
    const conflicting = {
      ...config, openaiApiTarget: workspace,
      additionalEnv: { [name]: 'https://other.example.com/v1' },
    };
    expect(() => buildProviderTargetEnv(conflicting)).toThrow(/Databricks.*target/);
    expect(() => buildOpenAiCredentialEnv({ config: conflicting, proxyIp: networkConfig.proxyIp })).toThrow(/Databricks.*target/);
  });

  it.each(['api.openai.com', 'api.anthropic.com', 'githubcopilot.com', 'api.githubcopilot.com', 'copilot-api.enterprise.ghe.com'])(
    'rejects a first-party workspace %s even when the target matches it',
    (host) => {
      expect(() => buildOpenAiCredentialEnv({
        config: { ...config, authDatabricksHost: `https://${host}`, openaiApiTarget: host },
        proxyIp: networkConfig.proxyIp,
      })).toThrow(/Databricks.*target/);
    },
  );

  it('allows multiple explicit selected targets sharing the workspace origin', () => {
    const matching = {
      ...config, openaiApiTarget: workspace, anthropicApiTarget: workspace,
      additionalEnv: {
        COPILOT_PROVIDER_BASE_URL: `https://${workspace}/byok`,
        GEMINI_API_TARGET: workspace,
        VERTEX_API_TARGET: workspace,
      },
    };
    expect(buildOpenAiCredentialEnv({ config: matching, proxyIp: networkConfig.proxyIp }).OPENAI_BASE_URL).toBeDefined();
  });

  it('rejects incomplete Databricks auth without falling back to a static key', () => {
    expect(() => buildApiProxyBaseEnv({ ...config, authDatabricksHost: undefined }, networkConfig)).toThrow(/Databricks host/);
    expect(() => buildApiProxyBaseEnv({ ...config, authOidcAudience: ' ' }, networkConfig)).toThrow(/oidcAudience/);
    expect(() => buildApiProxyBaseEnv({ ...config, openaiApiKey: 'static-key', openaiApiTarget: 'other.example.com' }, networkConfig))
      .toThrow(/Databricks.*target/);
  });

  it.each(['azure', 'aws', 'gcp'])('leaves other cloud provider %s keyless routing unchanged', (authProvider) => {
    const other = { ...config, authProvider, openaiApiTarget: workspace, anthropicApiTarget: workspace };
    expect(buildOpenAiCredentialEnv({ config: other, proxyIp: networkConfig.proxyIp })).toEqual({});
    expect(buildAnthropicCredentialEnv({ config: other, proxyIp: networkConfig.proxyIp })).toEqual({});
  });

  it.each([false, true])('isolates OIDC and auth settings with explicit env (envAll=%s)', (envAll) => {
    const privateEnvironment = {
      AWF_AUTH_TYPE: 'github-oidc',
      AWF_AUTH_PROVIDER: 'databricks',
      AWF_AUTH_DATABRICKS_HOST: config.authDatabricksHost,
      AWF_AUTH_DATABRICKS_CLIENT_ID: 'sidecar-client',
      AWF_AUTH_OIDC_AUDIENCE: 'env-audience',
      AWF_OPENAI_AUTH_HEADER: 'Authorization',
      AWF_OPENAI_AUTH_SCHEME: 'Bearer',
      AWF_ANTHROPIC_AUTH_HEADER: 'Authorization',
      AWF_ANTHROPIC_AUTH_SCHEME: 'Bearer',
      AWF_AUTH_ANTHROPIC_TOKEN_URL: 'https://exchange.example.com',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.example.com/idtoken',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'sidecar-runtime-token',
    };
    Object.assign(process.env, privateEnvironment);
    const privateConfig = {
      ...config, envAll, openaiApiTarget: workspace, anthropicApiTarget: workspace,
      additionalEnv: { ...privateEnvironment, AWF_AUTH_PRIVATE_EXTENSION: 'sidecar-only' },
    };
    const sidecar = buildApiProxyBaseEnv(privateConfig, networkConfig);
    expect(sidecar).toMatchObject({
      ...privateEnvironment,
      AWF_AUTH_OIDC_AUDIENCE: config.authOidcAudience,
    });
    const agent = {
      ...buildAgentEnvironment({ config: privateConfig, networkConfig, dnsServers: ['8.8.8.8'] }),
      ...buildAgentCredentialEnv({ config: privateConfig, networkConfig }),
    };
    for (const name of Object.keys(privateEnvironment)) expect(agent[name]).toBeUndefined();
    expect(agent.AWF_AUTH_PRIVATE_EXTENSION).toBeUndefined();
    expect(agent.OPENAI_BASE_URL).toBe('http://172.30.0.30:10000');
    expect(agent.ANTHROPIC_BASE_URL).toBe('http://172.30.0.30:10001');
  });
});

describe('static adapter auth schemes', () => {
  it('forwards config auth header/scheme settings to the sidecar', () => {
    const env = buildOidcEnv({
      ...baseConfig, workDir: process.cwd(),
      openaiApiAuthHeader: 'Authorization', openaiApiAuthScheme: 'Bearer',
      anthropicApiAuthHeader: 'Authorization', anthropicApiAuthScheme: 'Basic',
    });
    expect(env).toMatchObject({
      AWF_OPENAI_AUTH_HEADER: 'Authorization', AWF_OPENAI_AUTH_SCHEME: 'Bearer',
      AWF_ANTHROPIC_AUTH_HEADER: 'Authorization', AWF_ANTHROPIC_AUTH_SCHEME: 'Basic',
    });
  });

  it('uses explicit env auth settings but gives config options priority', () => {
    const env = buildOidcEnv({
      ...baseConfig, workDir: process.cwd(), openaiApiAuthScheme: 'Bearer',
      additionalEnv: { AWF_OPENAI_AUTH_SCHEME: 'Basic', AWF_ANTHROPIC_AUTH_SCHEME: 'Custom' },
    });
    expect(env.AWF_OPENAI_AUTH_SCHEME).toBe('Bearer');
    expect(env.AWF_ANTHROPIC_AUTH_SCHEME).toBe('Custom');
  });

  it.each(['', 'Bearer ', 'Bearer\n', 'Bearer\r\nInjected:', 'two tokens'])('rejects invalid explicit/env schemes %j', (scheme) => {
    expect(() => buildOidcEnv({ ...baseConfig, workDir: process.cwd(), openaiApiAuthScheme: scheme })).toThrow(/auth scheme/);
    expect(() => buildOidcEnv({
      ...baseConfig, workDir: process.cwd(), additionalEnv: { AWF_ANTHROPIC_AUTH_SCHEME: scheme },
    })).toThrow(/auth scheme/);
  });
});

describe('buildCredentialEnv', () => {
  it('includes OpenAI API key when set', () => {
    const env = buildCredentialEnv({ ...baseConfig, workDir: '/tmp/awf-test', openaiApiKey: 'sk-openai-test' });
    expect(env.OPENAI_API_KEY).toBe('sk-openai-test');
  });

  it('includes Anthropic API key when set', () => {
    const env = buildCredentialEnv({ ...baseConfig, workDir: '/tmp/awf-test', anthropicApiKey: 'sk-ant-test' });
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-test');
  });

  it('includes Copilot GitHub token when set', () => {
    const env = buildCredentialEnv({ ...baseConfig, workDir: '/tmp/awf-test', copilotGithubToken: 'ghu_test_token' });
    expect(env.COPILOT_GITHUB_TOKEN).toBe('ghu_test_token');
  });

  it('includes Gemini API key when set', () => {
    const env = buildCredentialEnv({ ...baseConfig, workDir: '/tmp/awf-test', geminiApiKey: 'gemini-test-key' });
    expect(env.GEMINI_API_KEY).toBe('gemini-test-key');
  });

  it('includes Google (Vertex) API key when set', () => {
    const env = buildCredentialEnv({ ...baseConfig, workDir: '/tmp/awf-test', googleApiKey: 'google-test-key' });
    expect(env.GOOGLE_API_KEY).toBe('google-test-key');
  });

  it('omits keys that are not set', () => {
    const env = buildCredentialEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.COPILOT_GITHUB_TOKEN).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.GOOGLE_API_KEY).toBeUndefined();
  });

  it('does not leak credential keys as unexpected fields', () => {
    const env = buildCredentialEnv({ ...baseConfig, workDir: '/tmp/awf-test', openaiApiKey: 'sk-only' });
    expect(Object.keys(env)).toEqual(['OPENAI_API_KEY']);
  });
});

describe('buildProviderRoutingEnv', () => {
  it('strips scheme from Copilot API target', () => {
    const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test', copilotApiTarget: 'https://api.githubcopilot.com' });
    expect(env.COPILOT_API_TARGET).toBe('api.githubcopilot.com');
  });

  it('forwards GITHUB_SERVER_URL from process.env when set', () => {
    const saved = process.env.GITHUB_SERVER_URL;
    process.env.GITHUB_SERVER_URL = 'https://github.mycompany.com';
    try {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.GITHUB_SERVER_URL).toBe('https://github.mycompany.com');
    } finally {
      if (saved !== undefined) process.env.GITHUB_SERVER_URL = saved;
      else delete process.env.GITHUB_SERVER_URL;
    }
  });

  it('omits GITHUB_SERVER_URL when not set', () => {
    const saved = process.env.GITHUB_SERVER_URL;
    delete process.env.GITHUB_SERVER_URL;
    try {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.GITHUB_SERVER_URL).toBeUndefined();
    } finally {
      if (saved !== undefined) process.env.GITHUB_SERVER_URL = saved;
    }
  });

  it('forwards AWF_PLATFORM_TYPE when set on config', () => {
    const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test', platformType: 'ghec' });
    expect(env.AWF_PLATFORM_TYPE).toBe('ghec');
  });

  it('forwards GITHUB_API_URL from process.env when set', () => {
    const saved = process.env.GITHUB_API_URL;
    process.env.GITHUB_API_URL = 'https://api.mycompany.ghe.com';
    try {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.GITHUB_API_URL).toBe('https://api.mycompany.ghe.com');
    } finally {
      if (saved !== undefined) process.env.GITHUB_API_URL = saved;
      else delete process.env.GITHUB_API_URL;
    }
  });

  it('forwards GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT from process.env when set', () => {
    const saved = { id: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT };
    process.env.GITHUB_RUN_ID = '12345';
    process.env.GITHUB_RUN_ATTEMPT = '2';
    try {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.GITHUB_RUN_ID).toBe('12345');
      expect(env.GITHUB_RUN_ATTEMPT).toBe('2');
    } finally {
      if (saved.id !== undefined) process.env.GITHUB_RUN_ID = saved.id;
      else delete process.env.GITHUB_RUN_ID;
      if (saved.attempt !== undefined) process.env.GITHUB_RUN_ATTEMPT = saved.attempt;
      else delete process.env.GITHUB_RUN_ATTEMPT;
    }
  });

  it('forwards COPILOT_INTEGRATION_ID trimmed when set in additionalEnv', () => {
    const env = buildProviderRoutingEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      additionalEnv: { COPILOT_INTEGRATION_ID: '  my-integration  ' },
    });
    expect(env.COPILOT_INTEGRATION_ID).toBe('my-integration');
  });

  it.each(['GITHUB_REPOSITORY', 'GITHUB_WORKFLOW_REF'])('forwards nonempty %s for routing evidence', (key) => {
    const saved = process.env[key];
    try {
      process.env[key] = '  owner/repo  ';
      expect(buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' })[key]).toBe('owner/repo');
      process.env[key] = '   ';
      expect(buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' })[key]).toBeUndefined();
      delete process.env[key];
      expect(buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' })[key]).toBeUndefined();
    } finally {
      if (saved !== undefined) process.env[key] = saved;
      else delete process.env[key];
    }
  });

  it('omits COPILOT_INTEGRATION_ID when whitespace-only', () => {
    const env = buildProviderRoutingEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      additionalEnv: { COPILOT_INTEGRATION_ID: '   ' },
    });
    expect(env.COPILOT_INTEGRATION_ID).toBeUndefined();
  });

  it('forwards GITHUB_COPILOT_INTEGRATION_ID trimmed when set in additionalEnv', () => {
    const env = buildProviderRoutingEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      additionalEnv: { GITHUB_COPILOT_INTEGRATION_ID: '  github-integration  ' },
    });
    expect(env.GITHUB_COPILOT_INTEGRATION_ID).toBe('github-integration');
  });

  it('forwards the default api-proxy shutdown timeout', () => {
    const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
    expect(env.AWF_API_PROXY_SHUTDOWN_TIMEOUT_MS).toBe('8000');
  });

  it('forwards OPENAI_ENDPOINT_OVERRIDE from process.env when set', () => {
    const saved = process.env.OPENAI_ENDPOINT_OVERRIDE;
    process.env.OPENAI_ENDPOINT_OVERRIDE = '  https://secret-router.example.com/internal/path  ';
    try {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.OPENAI_ENDPOINT_OVERRIDE).toBe('https://secret-router.example.com/internal/path');
    } finally {
      if (saved !== undefined) process.env.OPENAI_ENDPOINT_OVERRIDE = saved;
      else delete process.env.OPENAI_ENDPOINT_OVERRIDE;
    }
  });

  it('routes a secret-backed base URL (openaiBaseUrlEnv) to the sidecar target and base path', () => {
    const saved = process.env.CODEX_LB_BASE_URL;
    process.env.CODEX_LB_BASE_URL = 'https://lb.internal.example.com/v1';
    try {
      const env = buildProviderRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        openaiBaseUrlEnv: 'CODEX_LB_BASE_URL',
      });
      expect(env.OPENAI_API_TARGET).toBe('lb.internal.example.com');
      expect(env.OPENAI_API_BASE_PATH).toBe('/v1');
      expect(env.AWF_SENSITIVE_OPENAI_TARGET).toBe('lb.internal.example.com');
    } finally {
      if (saved !== undefined) process.env.CODEX_LB_BASE_URL = saved;
      else delete process.env.CODEX_LB_BASE_URL;
    }
  });

  it('fails fast when the configured openaiBaseUrlEnv variable is unset', () => {
    const saved = process.env.CODEX_LB_BASE_URL;
    delete process.env.CODEX_LB_BASE_URL;
    try {
      expect(() => buildProviderRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        openaiBaseUrlEnv: 'CODEX_LB_BASE_URL',
      })).toThrow(/is not set/);
    } finally {
      if (saved !== undefined) process.env.CODEX_LB_BASE_URL = saved;
    }
  });

  it('prefers OPENAI_ENDPOINT_OVERRIDE from additionalEnv over process.env', () => {
    const saved = process.env.OPENAI_ENDPOINT_OVERRIDE;
    process.env.OPENAI_ENDPOINT_OVERRIDE = 'https://process-env-router.example.com';
    try {
      const env = buildProviderRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        additionalEnv: { OPENAI_ENDPOINT_OVERRIDE: 'https://additional-env-router.example.com' },
      });
      expect(env.OPENAI_ENDPOINT_OVERRIDE).toBe('https://additional-env-router.example.com');
    } finally {
      if (saved !== undefined) process.env.OPENAI_ENDPOINT_OVERRIDE = saved;
      else delete process.env.OPENAI_ENDPOINT_OVERRIDE;
    }
  });
});

describe('resolveApiProxyShutdownTimeoutMs', () => {
  it('prefers trimmed additionalEnv values', () => {
    expect(resolveApiProxyShutdownTimeoutMs({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      additionalEnv: { AWF_API_PROXY_SHUTDOWN_TIMEOUT_MS: ' 15000 ' },
    })).toBe(15000);
  });

  it('falls back to the default for invalid values', () => {
    expect(resolveApiProxyShutdownTimeoutMs({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      additionalEnv: { AWF_API_PROXY_SHUTDOWN_TIMEOUT_MS: '0' },
    })).toBe(8000);
  });
});

describe('buildProxyRoutingEnv', () => {
  it('forwards catalogue controls without changing the Squid route', () => {
    const modelCatalogue = { enabled: true, offline: true, refreshSeconds: 300 };
    const env = buildApiProxyBaseEnv({ ...baseConfig, workDir: '/tmp/awf-test', modelCatalogue }, networkConfig);
    expect(JSON.parse(env.AWF_MODEL_CATALOGUE)).toEqual(modelCatalogue);
    expect(env.HTTPS_PROXY).toBe('http://172.30.0.10:3128');
  });
  it('sets HTTP_PROXY and HTTPS_PROXY to point to Squid', () => {
    const env = buildProxyRoutingEnv(networkConfig);
    expect(env.HTTP_PROXY).toBe('http://172.30.0.10:3128');
    expect(env.HTTPS_PROXY).toBe('http://172.30.0.10:3128');
    expect(env.https_proxy).toBe('http://172.30.0.10:3128');
  });

  it('sets NO_PROXY to exclude localhost addresses', () => {
    const env = buildProxyRoutingEnv(networkConfig);
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
  });

  it('uses the configured squidIp', () => {
    const env = buildProxyRoutingEnv({ ...networkConfig, squidIp: '192.168.1.10' });
    expect(env.HTTP_PROXY).toBe('http://192.168.1.10:3128');
  });
});

describe('buildOtelEnv', () => {
  let savedEnv: Record<string, string | undefined>;
  const otelVars = [
    'GH_AW_OTLP_ENDPOINTS',
    'OTEL_EXPORTER_OTLP_ENDPOINT',
    'OTEL_EXPORTER_OTLP_HEADERS',
    'GITHUB_AW_OTEL_TRACE_ID',
    'GITHUB_AW_OTEL_PARENT_SPAN_ID',
    'GH_AW_OTLP_WORKLOAD_IDENTITY',
    'ACTIONS_ID_TOKEN_REQUEST_URL',
    'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
    'OTEL_SERVICE_NAME',
  ];

  beforeEach(() => {
    savedEnv = {};
    for (const key of otelVars) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of otelVars) {
      if (savedEnv[key] !== undefined) process.env[key] = savedEnv[key];
      else delete process.env[key];
    }
  });

  it('defaults OTEL_SERVICE_NAME to awf-api-proxy', () => {
    const env = buildOtelEnv();
    expect(env.OTEL_SERVICE_NAME).toBe('awf-api-proxy');
  });

  it('uses OTEL_SERVICE_NAME from process.env when set', () => {
    process.env.OTEL_SERVICE_NAME = 'custom-service';
    const env = buildOtelEnv();
    expect(env.OTEL_SERVICE_NAME).toBe('custom-service');
  });

  it('forwards OTEL_EXPORTER_OTLP_ENDPOINT when set', () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://otel.example.com';
    const env = buildOtelEnv();
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://otel.example.com');
  });

  it('forwards GH_AW_OTLP_ENDPOINTS with collector credentials unchanged', () => {
    const endpoints = JSON.stringify([
      { url: 'https://otel.example.com/v1/traces?ingest=endpoint-canary', headers: 'authorization=Bearer%20first-canary' },
      { url: 'https://second.example.com', headers: 'x-api-key=second-canary' },
    ]);
    process.env.GH_AW_OTLP_ENDPOINTS = endpoints;
    const env = buildOtelEnv();
    expect(env.GH_AW_OTLP_ENDPOINTS).toBe(endpoints);
  });

  it('forwards workload identity and GitHub OIDC runtime credentials together', () => {
    process.env.GH_AW_OTLP_WORKLOAD_IDENTITY = '{"provider":"gcp","audience":"projects/123/providers/github"}';
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://actions.example/oidc';
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'runtime-token';

    const env = buildOtelEnv();

    expect(env.GH_AW_OTLP_WORKLOAD_IDENTITY).toBe(process.env.GH_AW_OTLP_WORKLOAD_IDENTITY);
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBe('https://actions.example/oidc');
    expect(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBe('runtime-token');
  });

  it('forwards GITHUB_AW_OTEL_TRACE_ID and GITHUB_AW_OTEL_PARENT_SPAN_ID when set', () => {
    process.env.GITHUB_AW_OTEL_TRACE_ID = 'trace-abc';
    process.env.GITHUB_AW_OTEL_PARENT_SPAN_ID = 'span-xyz';
    const env = buildOtelEnv();
    expect(env.GITHUB_AW_OTEL_TRACE_ID).toBe('trace-abc');
    expect(env.GITHUB_AW_OTEL_PARENT_SPAN_ID).toBe('span-xyz');
  });

  it('omits optional OTEL vars when not set in process.env', () => {
    const env = buildOtelEnv();
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined();
    expect(env.GH_AW_OTLP_ENDPOINTS).toBeUndefined();
    expect(env.GITHUB_AW_OTEL_TRACE_ID).toBeUndefined();
  });
});

describe('buildRateLimitEnv', () => {
  it('sets AWF_RATE_LIMIT_* vars when rateLimitConfig is provided', () => {
    const env = buildRateLimitEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      rateLimitConfig: { enabled: true, rpm: 30, rph: 500, bytesPm: 10485760 },
    });
    expect(env.AWF_RATE_LIMIT_ENABLED).toBe('true');
    expect(env.AWF_RATE_LIMIT_RPM).toBe('30');
    expect(env.AWF_RATE_LIMIT_RPH).toBe('500');
    expect(env.AWF_RATE_LIMIT_BYTES_PM).toBe('10485760');
  });

  it('omits rate limit vars when rateLimitConfig is not provided', () => {
    const env = buildRateLimitEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
    expect(env.AWF_RATE_LIMIT_ENABLED).toBeUndefined();
    expect(env.AWF_RATE_LIMIT_RPM).toBeUndefined();
  });

  it('sets AWF_MAX_AI_CREDITS when configured', () => {
    const env = buildRateLimitEnv({ ...baseConfig, workDir: '/tmp/awf-test', maxAiCredits: 1.25 });
    expect(env.AWF_MAX_AI_CREDITS).toBe('1.25');
  });

  it.each([-1, 0, undefined])('omits AWF_MAX_AI_CREDITS for a disabled budget (%s)', (maxAiCredits) => {
    const env = buildRateLimitEnv({ ...baseConfig, workDir: '/tmp/awf-test', maxAiCredits });
    expect(env).not.toHaveProperty('AWF_MAX_AI_CREDITS');
  });

  it('sets model multiplier environment variables when configured', () => {
    const env = buildRateLimitEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      modelMultipliers: { 'gpt-4o': 2 },
      defaultModelMultiplier: 1.5,
    });
    expect(env.AWF_MODEL_MULTIPLIERS).toBe('{"gpt-4o":2}');
    expect(env.AWF_DEFAULT_MODEL_MULTIPLIER).toBe('1.5');
  });

  it('sets AWF_API_PROXY_PROVIDERS when provider pricing overlays are configured', () => {
    const providers = {
      anthropic: {
        models: {
          'custom-model': { cost: { input: '3e-06', output: '1.5e-05' } },
        },
      },
    };
    const env = buildRateLimitEnv({ ...baseConfig, workDir: '/tmp/awf-test', apiProxyProviders: providers });
    expect(JSON.parse(env.AWF_API_PROXY_PROVIDERS)).toEqual(providers);
  });

  it('passes a versioned model pricing catalog to the API proxy', () => {
    const modelPricingCatalog = {
      schemaVersion: 1 as const,
      unit: 'USD_PER_1M_TOKENS' as const,
      catalogId: 'github/gh-aw/model-pricing',
      version: 'sha256:catalog-v1',
      providers: {
        copilot: {
          models: {
            'gpt-6.1-sol': {
              input: 10,
              cachedInput: 1,
              cacheWrite: null,
              output: 50,
              reasoning: 50,
            },
          },
        },
      },
    };
    const env = buildRateLimitEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      modelPricingCatalog,
    });

    expect(JSON.parse(env.AWF_MODEL_PRICING_CATALOG)).toEqual(modelPricingCatalog);
  });

  it('sets AWF_MAX_RUNS when configured', () => {
    const env = buildRateLimitEnv({ ...baseConfig, workDir: '/tmp/awf-test', maxRuns: 25 });
    expect(env.AWF_MAX_RUNS).toBe('25');
  });

  it('sets AWF_MAX_PERMISSION_DENIED when configured', () => {
    const env = buildRateLimitEnv({ ...baseConfig, workDir: '/tmp/awf-test', maxPermissionDenied: 3 });
    expect(env.AWF_MAX_PERMISSION_DENIED).toBe('3');
  });

  it('sets AWF_MAX_CACHE_MISSES when configured', () => {
    const env = buildRateLimitEnv({ ...baseConfig, workDir: '/tmp/awf-test', maxCacheMisses: 3 });
    expect(env.AWF_MAX_CACHE_MISSES).toBe('3');
  });

  it('sets AWF_AGENT_TIMEOUT_MINUTES when configured', () => {
    const env = buildRateLimitEnv({ ...baseConfig, workDir: '/tmp/awf-test', agentTimeout: 30 });
    expect(env.AWF_AGENT_TIMEOUT_MINUTES).toBe('30');
    expect(env.AWF_AGENT_RUNTIME_START_FILE).toBe('/var/log/api-proxy/agent-runtime/host-started-at-ms');
  });

  it('sets AWF_MAX_MODEL_MULTIPLIER when maxModelMultiplierCap is configured', () => {
    const env = buildRateLimitEnv({ ...baseConfig, workDir: '/tmp/awf-test', maxModelMultiplierCap: 5 });
    expect(env.AWF_MAX_MODEL_MULTIPLIER).toBe('5');
  });
});

describe('buildModelPolicyEnv', () => {
  it('trims the host cyber program and honors empty explicit overrides', () => {
    const key = 'AWF_OPENAI_CYBER_ACCESS_PROGRAM';
    const previous = process.env[key];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-cyber-env-'));
    try {
      process.env[key] = '  daybreak_blue  ';
      const config = { ...baseConfig, workDir: '/tmp/awf-test' };
      expect(buildModelPolicyEnv(config)[key]).toBe('daybreak_blue');
      expect(buildModelPolicyEnv({ ...config, additionalEnv: { [key]: '' } })[key]).toBeUndefined();
      const envFile = path.join(dir, 'env');
      fs.writeFileSync(envFile, `${key}=\n`);
      expect(buildModelPolicyEnv({ ...config, envFile })[key]).toBeUndefined();
      expect(buildModelPolicyEnv({ ...config, envFile, additionalEnv: { [key]: 'daybreak_blue' } })[key])
        .toBe('daybreak_blue');
    } finally {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['daybreak_blue', 'unknown', ''])('forwards only the supported OpenAI cyber program (%s)', value => {
    const env = buildModelPolicyEnv({
      ...baseConfig, workDir: '/tmp/awf-test', additionalEnv: { AWF_OPENAI_CYBER_ACCESS_PROGRAM: value },
    });
    expect(env.AWF_OPENAI_CYBER_ACCESS_PROGRAM).toBe(value === 'daybreak_blue' ? value : undefined);
  });

  it('sets AWF_MODEL_ALIASES when modelAliases is configured', () => {
    const env = buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', modelAliases: { 'fast': ['gpt-4o-mini'] } });
    expect(env.AWF_MODEL_ALIASES).toBe('{"models":{"fast":["gpt-4o-mini"]}}');
  });

  it('sets AWF_MODEL_FALLBACK when modelFallback is configured', () => {
    const env = buildModelPolicyEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      modelFallback: { enabled: false, strategy: 'middle_power' as const },
    });
    expect(env.AWF_MODEL_FALLBACK).toBe('{"enabled":false,"strategy":"middle_power"}');
  });

  it('sets AWF_FALLBACK_MODELS when fallbackModels is configured', () => {
    const env = buildModelPolicyEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      fallbackModels: ['gpt-5.4', 'claude-sonnet-4.6'],
    });
    expect(env.AWF_FALLBACK_MODELS).toBe('["gpt-5.4","claude-sonnet-4.6"]');
  });

  it('omits AWF_FALLBACK_MODELS when fallbackModels is empty or unset', () => {
    expect(buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', fallbackModels: [] }))
      .not.toHaveProperty('AWF_FALLBACK_MODELS');
    expect(buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test' }))
      .not.toHaveProperty('AWF_FALLBACK_MODELS');
  });

it('buildModelPolicyEnv no longer sets AWF_ROUTING_CONFIG when modelRouting is configured', () => {
    const env = buildModelPolicyEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      modelRouting: {
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/tmp/gh-aw/routing-conversation.json' },
      },
    });
    expect(env.AWF_ROUTING_CONFIG).toBeUndefined();
  });

  it('sets AWF_ALLOWED_MODELS when allowedModels is non-empty', () => {
    const env = buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', allowedModels: ['gpt-4o', 'claude-3-5-sonnet'] });
    expect(env.AWF_ALLOWED_MODELS).toBe('["gpt-4o","claude-3-5-sonnet"]');
  });

  describe('buildModelRoutingEnv', () => {
    const { buildModelRoutingEnv } = testHelpers;

    it('rewrites AWF_ROUTING_CONFIG to the staged container input path', () => {
      const env = buildModelRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        experimentalModelRouting: true,
        modelRouting: {
          candidateModels: ['gpt-5.6-luna'],
          topK: 2,
          objective: { goal: 'cost', mode: 'balanced' },
          task: { conversationFile: '/host/conversation.json' },
        },
        modelRoutingBootstrap: {
          root: '/tmp/awf-test-routing',
          inputDir: '/tmp/awf-test-routing/input',
          outputDir: '/tmp/awf-test-routing/output',
          inputFile: '/tmp/awf-test-routing/input/conversation.json',
          containerInputFile: '/run/awf-routing/input/conversation.json',
          containerOutputDir: '/run/awf-routing/output',
        },
      });
      expect(env.AWF_ROUTING_CONFIG).toBe(
        '{"candidateModels":["gpt-5.6-luna"],"topK":2,"objective":{"goal":"cost","mode":"balanced"},"task":{"conversationFile":"/run/awf-routing/input/conversation.json"}}'
      );
      expect(JSON.parse(env.AWF_ROUTING_CONFIG)).not.toHaveProperty('endpoints');
      expect(JSON.parse(env.AWF_ROUTING_CONFIG)).not.toHaveProperty('supportedEfforts');
      expect(JSON.parse(env.AWF_ROUTING_CONFIG)).not.toHaveProperty('allowNoEffort');

      const withConstraints = buildModelRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        experimentalModelRouting: true,
        modelRouting: {
          endpoints: ['/responses', '/chat/completions'],
          supportedEfforts: ['low', 'medium', 'high'],
          allowNoEffort: false,
          objective: { goal: 'cost', mode: 'balanced' },
          task: { conversationFile: '/host/conversation.json' },
        },
        modelRoutingBootstrap: {
          root: '/tmp/awf-test-routing',
          inputDir: '/tmp/awf-test-routing/input',
          outputDir: '/tmp/awf-test-routing/output',
          inputFile: '/tmp/awf-test-routing/input/conversation.json',
          containerInputFile: '/run/awf-routing/input/conversation.json',
          containerOutputDir: '/run/awf-routing/output',
        },
      });
      expect(JSON.parse(withConstraints.AWF_ROUTING_CONFIG)).toEqual({
        endpoints: ['/responses', '/chat/completions'],
        supportedEfforts: ['low', 'medium', 'high'],
        allowNoEffort: false,
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/run/awf-routing/input/conversation.json' },
      });
    });

    it('gives the proxy the staged adaptive summary, never the host path', () => {
      const staging = {
        root: '/tmp/awf-test-routing',
        inputDir: '/tmp/awf-test-routing/input',
        outputDir: '/tmp/awf-test-routing/output',
        inputFile: '/tmp/awf-test-routing/input/conversation.json',
        containerInputFile: '/run/awf-routing/input/conversation.json',
        containerOutputDir: '/run/awf-routing/output',
      };
      const config = {
        ...baseConfig,
        workDir: '/tmp/awf-test',
        experimentalModelRouting: true,
        modelRouting: {
          adaptiveSummaryFile: '/runner/temp/gh-aw/adaptive-summary.json',
          objective: { goal: 'cost' as const, mode: 'balanced' as const },
          task: { conversationFile: '/host/conversation.json' },
        },
      };
      const env = buildModelRoutingEnv({
        ...config,
        modelRoutingBootstrap: {
          ...staging,
          adaptiveInputFile: '/tmp/awf-test-routing/input/adaptive-summary.json',
          containerAdaptiveInputFile: '/run/awf-routing/input/adaptive-summary.json',
        },
      });
      expect(JSON.parse(env.AWF_ROUTING_CONFIG)).toEqual({
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/run/awf-routing/input/conversation.json' },
        adaptiveSummaryFile: '/run/awf-routing/input/adaptive-summary.json',
      });
      expect(() => buildModelRoutingEnv({ ...config, modelRoutingBootstrap: staging }))
        .toThrow('Model routing was configured but the routing conversation was not staged');
    });

    it('requires host staging before routing env generation', () => {
      expect(() => buildModelRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        experimentalModelRouting: true,
        modelRouting: {
          objective: { goal: 'cost', mode: 'balanced' },
          task: { conversationFile: '/host/conversation.json' },
        },
      })).toThrow('Model routing was configured but the routing conversation was not staged');
    });

    it('rewrites subagentsFile for sub-agent-only and combined runs without leaking host paths', () => {
      const subagentOnlyEnv = buildModelRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        experimentalModelRouting: true,
        modelRouting: {
          subagentsFile: '/var/tmp/subagents.json',
        },
        modelRoutingBootstrap: {
          root: '/tmp/awf-test-routing',
          inputDir: '/tmp/awf-test-routing/input',
          outputDir: '/tmp/awf-test-routing/output',
          containerOutputDir: '/run/awf-routing/output',
          subagentsInputFile: '/tmp/awf-test-routing/input/subagents.json',
          containerSubagentsInputFile: '/run/awf-routing/input/subagents.json',
        },
      });
      expect(JSON.parse(subagentOnlyEnv.AWF_ROUTING_CONFIG)).toEqual({
        subagentsFile: '/run/awf-routing/input/subagents.json',
      });

      const combinedEnv = buildModelRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        experimentalModelRouting: true,
        modelRouting: {
          objective: { goal: 'cost', mode: 'balanced' },
          task: { conversationFile: '/host/conversation.json' },
          subagentsFile: '/var/tmp/subagents.json',
        },
        modelRoutingBootstrap: {
          root: '/tmp/awf-test-routing',
          inputDir: '/tmp/awf-test-routing/input',
          outputDir: '/tmp/awf-test-routing/output',
          inputFile: '/tmp/awf-test-routing/input/conversation.json',
          containerInputFile: '/run/awf-routing/input/conversation.json',
          containerOutputDir: '/run/awf-routing/output',
          subagentsInputFile: '/tmp/awf-test-routing/input/subagents.json',
          containerSubagentsInputFile: '/run/awf-routing/input/subagents.json',
        },
      });
      expect(JSON.parse(combinedEnv.AWF_ROUTING_CONFIG)).toEqual({
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/run/awf-routing/input/conversation.json' },
        subagentsFile: '/run/awf-routing/input/subagents.json',
      });

      expect(() => buildModelRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        experimentalModelRouting: true,
        modelRouting: { subagentsFile: '/var/tmp/subagents.json' },
        modelRoutingBootstrap: {
          root: '/tmp/awf-test-routing',
          inputDir: '/tmp/awf-test-routing/input',
          outputDir: '/tmp/awf-test-routing/output',
          containerOutputDir: '/run/awf-routing/output',
        },
      })).toThrow('Model routing was configured but the routing conversation was not staged');
    });

    it('omits routing environment without both the opt-in and a request', () => {
      const config = {
        ...baseConfig,
        workDir: '/tmp/awf-test',
        modelRouting: {
          objective: { goal: 'cost' as const, mode: 'balanced' as const },
          task: { conversationFile: '/host/conversation.json' },
        },
      };
      expect(buildModelRoutingEnv(config)).toEqual({});
      expect(buildModelRoutingEnv({ ...config, experimentalModelRouting: false })).toEqual({});
      expect(buildModelRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test', experimentalModelRouting: true })).toEqual({});
    });
  });

  it('forwards an empty allowedModels list so the proxy rejects the invalid policy', () => {
    const env = buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', allowedModels: [] });
    expect(env.AWF_ALLOWED_MODELS).toBe('[]');
  });

  it('sets AWF_DISALLOWED_MODELS when disallowedModels is non-empty', () => {
    const env = buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', disallowedModels: ['gpt-3.5-turbo'] });
    expect(env.AWF_DISALLOWED_MODELS).toBe('["gpt-3.5-turbo"]');
  });

  it('sets AWF_ANTHROPIC_AUTO_CACHE when anthropicAutoCache is set', () => {
    const env = buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', anthropicAutoCache: true });
    expect(env.AWF_ANTHROPIC_AUTO_CACHE).toBe('1');
  });

  it('sets AWF_ENABLE_TOKEN_STEERING when enableTokenSteering is true', () => {
    const env = buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', enableTokenSteering: true });
    expect(env.AWF_ENABLE_TOKEN_STEERING).toBe('true');
  });

  it('sets AWF_DEBUG_TOKENS when debugTokens is true', () => {
    const env = buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', debugTokens: true });
    expect(env.AWF_DEBUG_TOKENS).toBe('1');
  });

  it('sets AWF_CAPTURE_BLOCKED_LLM_REQUESTS when captureBlockedRequests is truthy', () => {
    const env = buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', captureBlockedRequests: true });
    expect(env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS).toBe('true');
  });

  it('omits AWF_CAPTURE_BLOCKED_LLM_REQUESTS when captureBlockedRequests is false', () => {
    const env = buildModelPolicyEnv({ ...baseConfig, workDir: '/tmp/awf-test', captureBlockedRequests: false });
    expect(env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS).toBeUndefined();
  });
});

describe('buildOidcEnv', () => {
  let restoreOidcEnvironment: () => void;

  beforeEach(() => {
    restoreOidcEnvironment = saveAndClearOidcEnvironment();
  });

  afterEach(() => {
    restoreOidcEnvironment();
  });

  it('forwards ACTIONS_ID_TOKEN_REQUEST_* when auth type is github-oidc', () => {
    process.env.AWF_AUTH_TYPE = 'github-oidc';
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://actions.local/token';
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'runtime-token';
    const env = buildOidcEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBe('https://actions.local/token');
    expect(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBe('runtime-token');
  });

  it('does not forward ACTIONS_ID_TOKEN_REQUEST_* when auth type is not github-oidc', () => {
    process.env.AWF_AUTH_TYPE = 'static';
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://actions.local/token';
    const env = buildOidcEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBeUndefined();
  });

  it('normalizes auth type case-insensitively (GitHub-OIDC → github-oidc)', () => {
    process.env.AWF_AUTH_TYPE = '  GitHub-OIDC  ';
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://actions.local/token';
    const env = buildOidcEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBe('https://actions.local/token');
  });

  it('prefers config.authType over process.env.AWF_AUTH_TYPE', () => {
    process.env.AWF_AUTH_TYPE = 'static';
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://actions.local/token';
    const env = buildOidcEnv({ ...baseConfig, workDir: '/tmp/awf-test', authType: 'github-oidc' });
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBe('https://actions.local/token');
  });

  it('forwards ACTIONS_ID_TOKEN_REQUEST_* when AWF_AUTH_TYPE is set via additionalEnv', () => {
    process.env.ACTIONS_ID_TOKEN_REQUEST_URL = 'https://actions.local/token';
    process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN = 'runtime-token';
    const env = buildOidcEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      additionalEnv: { AWF_AUTH_TYPE: 'github-oidc' },
    });
    expect(env.ACTIONS_ID_TOKEN_REQUEST_URL).toBe('https://actions.local/token');
    expect(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBe('runtime-token');
  });

  it('sets custom OpenAI auth header when openaiApiAuthHeader is configured', () => {
    const env = buildOidcEnv({ ...baseConfig, workDir: '/tmp/awf-test', openaiApiAuthHeader: 'X-Custom-OpenAI-Auth' });
    expect(env.AWF_OPENAI_AUTH_HEADER).toBe('X-Custom-OpenAI-Auth');
  });

  it('sets custom Anthropic auth header when anthropicApiAuthHeader is configured', () => {
    const env = buildOidcEnv({ ...baseConfig, workDir: '/tmp/awf-test', anthropicApiAuthHeader: 'X-Custom-Anthropic-Auth' });
    expect(env.AWF_ANTHROPIC_AUTH_HEADER).toBe('X-Custom-Anthropic-Auth');
  });

  it('forwards GCP WIF auth values supplied via additionalEnv to the sidecar', () => {
    const env = buildOidcEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      additionalEnv: {
        AWF_AUTH_TYPE: 'github-oidc',
        AWF_AUTH_PROVIDER: 'gcp',
        AWF_AUTH_GCP_WORKLOAD_IDENTITY_PROVIDER: 'projects/123/locations/global/workloadIdentityPools/pool/providers/github',
        AWF_AUTH_GCP_SERVICE_ACCOUNT: 'vertex-sa@example.iam.gserviceaccount.com',
        AWF_AUTH_GCP_PROJECT: 'vertex-project',
        AWF_AUTH_GCP_LOCATION: 'us-central1',
      },
    });
    expect(env.AWF_AUTH_TYPE).toBe('github-oidc');
    expect(env.AWF_AUTH_PROVIDER).toBe('gcp');
    expect(env.AWF_AUTH_GCP_WORKLOAD_IDENTITY_PROVIDER).toBe('projects/123/locations/global/workloadIdentityPools/pool/providers/github');
    expect(env.AWF_AUTH_GCP_SERVICE_ACCOUNT).toBe('vertex-sa@example.iam.gserviceaccount.com');
    expect(env.AWF_AUTH_GCP_PROJECT).toBe('vertex-project');
    expect(env.AWF_AUTH_GCP_LOCATION).toBe('us-central1');
  });

  it('forwards OpenAI WIF identifiers supplied via additionalEnv to the sidecar', () => {
    const env = buildOidcEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      additionalEnv: {
        AWF_AUTH_TYPE: 'github-oidc',
        AWF_AUTH_PROVIDER: 'openai',
        AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID: 'idp_test',
        AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID: 'sa_test',
      },
    });
    expect(env.AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID).toBe('idp_test');
    expect(env.AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID).toBe('sa_test');
  });

  it('forwards compiler-provided GCP project and location from the host environment', () => {
    const originalEnv = process.env;
    process.env = {
      ...originalEnv,
      AWF_AUTH_GCP_PROJECT: 'vertex-project',
      AWF_AUTH_GCP_LOCATION: 'global',
    };
    try {
      const env = buildOidcEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.AWF_AUTH_GCP_PROJECT).toBe('vertex-project');
      expect(env.AWF_AUTH_GCP_LOCATION).toBe('global');
    } finally {
      process.env = originalEnv;
    }
  });

  it('prefers explicit auth config fields over additionalEnv values', () => {
    const env = buildOidcEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      authProvider: 'gcp',
      additionalEnv: { AWF_AUTH_PROVIDER: 'azure' },
    });
    expect(env.AWF_AUTH_PROVIDER).toBe('gcp');
  });

  it('sets AWF_AUTH_ANTHROPIC_TOKEN_URL when anthropicTokenUrl is configured', () => {
    const env = buildOidcEnv({ ...baseConfig, workDir: '/tmp/awf-test', anthropicTokenUrl: 'https://auth.anthropic.com/token' });
    expect(env.AWF_AUTH_ANTHROPIC_TOKEN_URL).toBe('https://auth.anthropic.com/token');
  });
});

describe('buildApiProxyBaseEnv (orchestrator)', () => {
  it('composes all sub-builders into a single env record', () => {
    const env = buildApiProxyBaseEnv({
      ...baseConfig,
      workDir: '/tmp/awf-test',
      openaiApiKey: 'sk-test-openai',
      copilotApiTarget: 'https://api.githubcopilot.com',
      rateLimitConfig: { enabled: true, rpm: 60, rph: 1000, bytesPm: 52428800 },
    }, networkConfig);

    // credential
    expect(env.OPENAI_API_KEY).toBe('sk-test-openai');
    // provider routing
    expect(env.COPILOT_API_TARGET).toBe('api.githubcopilot.com');
    // proxy routing
    expect(env.HTTP_PROXY).toBe('http://172.30.0.10:3128');
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    // otel
    expect(env.OTEL_SERVICE_NAME).toBe('awf-api-proxy');
    // rate limit
    expect(env.AWF_RATE_LIMIT_ENABLED).toBe('true');
    expect(env.AWF_RATE_LIMIT_RPM).toBe('60');
  });
});
