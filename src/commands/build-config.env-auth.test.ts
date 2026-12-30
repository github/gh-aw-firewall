import { buildConfig } from './build-config';
import { testHelpers as apiProxyEnvTestHelpers } from '../services/api-proxy-env-config';
import { buildMinimalBuildConfigInput as makeInputs, useBuildConfigEnv } from '../test-helpers/build-config.test-utils';
import * as githubEnv from '../github-env';
import { resolveDatabricksOidcHost } from '../api-proxy-config-validation';

describe('buildConfig', () => {
  useBuildConfigEnv();

  describe('injected environment fallbacks', () => {
    const env = {
      AWF_AUDIT_DIR: '/injected/audit',
      AWF_SESSION_STATE_DIR: '/injected/state',
      AWF_DEBUG_TOKENS: '1',
      AWF_TOKEN_LOG_DIR: ' /injected/tokens ',
      AWF_CAPTURE_BLOCKED_LLM_REQUESTS: 'redacted',
      AWF_MAX_BLOCKED_CAPTURE_BYTES: '2048',
    };

    it('uses the supplied environment without mutating it', () => {
      const config = buildConfig(makeInputs(), Object.freeze(env));
      expect(config).toMatchObject({
        auditDir: '/injected/audit',
        sessionStateDir: '/injected/state',
        debugTokens: true,
        tokenLogDir: '/injected/tokens',
        captureBlockedRequests: undefined,
        maxCapturedBytes: 2048,
      });
    });

    it('preserves option precedence, including false, zero, and empty strings', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          auditDir: '/options/audit',
          sessionStateDir: '/options/state',
          debugTokens: false,
          tokenLogDir: '',
          captureBlockedRequests: false,
          maxCapturedBytes: 0,
        },
      }), env);
      expect(config).toMatchObject({
        auditDir: '/options/audit',
        sessionStateDir: '/options/state',
        debugTokens: false,
        tokenLogDir: '',
        captureBlockedRequests: false,
        maxCapturedBytes: 0,
      });
    });

    it('retains the directory fallbacks for empty option values', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, auditDir: '', sessionStateDir: '' },
      }), env);
      expect(config.auditDir).toBe(env.AWF_AUDIT_DIR);
      expect(config.sessionStateDir).toBe(env.AWF_SESSION_STATE_DIR);
    });

    it('does not fall back to the host environment when an empty environment is supplied', () => {
      process.env.AWF_AUDIT_DIR = '/host/audit';
      process.env.AWF_SESSION_STATE_DIR = '/host/state';
      process.env.AWF_DEBUG_TOKENS = '1';
      process.env.AWF_TOKEN_LOG_DIR = '/host/tokens';
      process.env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS = 'full';
      process.env.AWF_MAX_BLOCKED_CAPTURE_BYTES = '4096';
      process.env.OPENAI_API_KEY = 'test-host-only';
      process.env.AWF_AUTH_TYPE = 'host-auth';

      const config = buildConfig(makeInputs(), {});
      expect(config).toMatchObject({
        auditDir: undefined,
        sessionStateDir: undefined,
        debugTokens: undefined,
        tokenLogDir: undefined,
        captureBlockedRequests: undefined,
        maxCapturedBytes: undefined,
        openaiApiKey: undefined,
      });
      expect(config).not.toHaveProperty('authType');
    });

    it.each(['', ' ', '0', 'true'])('only enables debug tokens for the exact value 1, not %j', (value) => {
      expect(buildConfig(makeInputs(), { AWF_DEBUG_TOKENS: value }).debugTokens).toBeUndefined();
    });

    it('preserves empty environment and numeric conversion behavior', () => {
      const config = buildConfig(makeInputs(), {
        AWF_AUDIT_DIR: '',
        AWF_SESSION_STATE_DIR: '',
        AWF_TOKEN_LOG_DIR: ' \t ',
        AWF_CAPTURE_BLOCKED_LLM_REQUESTS: '',
        AWF_MAX_BLOCKED_CAPTURE_BYTES: '',
      });
      expect(config.auditDir).toBe('');
      expect(config.sessionStateDir).toBe('');
      expect(config.tokenLogDir).toBeUndefined();
      expect(config.captureBlockedRequests).toBeUndefined();
      expect(config.maxCapturedBytes).toBeUndefined();
      expect(buildConfig(makeInputs(), { AWF_MAX_BLOCKED_CAPTURE_BYTES: '0' }).maxCapturedBytes).toBe(0);
      expect(buildConfig(makeInputs(), { AWF_MAX_BLOCKED_CAPTURE_BYTES: 'invalid' }).maxCapturedBytes).toBeNaN();
    });
  });

  describe('auth environment precedence during assembly', () => {
    const fileEnv = {
      AWF_OPENAI_AUTH_SCHEME: 'FileOpenAI',
      AWF_ANTHROPIC_AUTH_SCHEME: 'FileAnthropic',
      AWF_AUTH_DATABRICKS_HOST: 'https://file.databricks.example',
      AWF_AUTH_DATABRICKS_CLIENT_ID: 'file-client',
    };
    const cliEnv = {
      AWF_OPENAI_AUTH_SCHEME: 'CliOpenAI',
      AWF_ANTHROPIC_AUTH_SCHEME: 'CliAnthropic',
      AWF_AUTH_DATABRICKS_HOST: 'https://cli.databricks.example',
      AWF_AUTH_DATABRICKS_CLIENT_ID: 'cli-client',
    };
    const configValues = {
      openaiApiAuthScheme: 'ConfigOpenAI',
      anthropicApiAuthScheme: 'ConfigAnthropic',
      authDatabricksHost: 'https://config.databricks.example',
      authDatabricksClientId: 'config-client',
    };

    beforeEach(() => {
      process.env.AWF_OPENAI_AUTH_SCHEME = 'HostOpenAI';
      process.env.AWF_ANTHROPIC_AUTH_SCHEME = 'HostAnthropic';
      process.env.AWF_AUTH_DATABRICKS_HOST = 'https://host.databricks.example';
      process.env.AWF_AUTH_DATABRICKS_CLIENT_ID = 'host-client';
      jest.spyOn(githubEnv, 'readEnvFile').mockReturnValue(fileEnv);
    });

    afterEach(() => jest.restoreAllMocks());

    it.each([
      ['host', {}, {}, undefined, 'HostOpenAI', 'HostAnthropic', 'https://host.databricks.example', 'host-client'],
      ['env file', {}, {}, 'file.env', 'FileOpenAI', 'FileAnthropic', 'https://file.databricks.example', 'file-client'],
      ['--env', {}, cliEnv, 'file.env', 'CliOpenAI', 'CliAnthropic', 'https://cli.databricks.example', 'cli-client'],
      ['config', configValues, cliEnv, 'file.env', 'ConfigOpenAI', 'ConfigAnthropic', 'https://config.databricks.example', 'config-client'],
    ])('uses %s values for routing and sidecar', (_source, values, additionalEnv, envFile, openai, anthropic, host, clientId) => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options, ...values, envFile,
          authType: 'github-oidc', authProvider: 'databricks', authOidcAudience: 'audience',
        },
        additionalEnv,
      }));
      expect(resolveDatabricksOidcHost(config)?.origin).toBe(host);
      expect(apiProxyEnvTestHelpers.buildOidcEnv(config)).toMatchObject({
        AWF_OPENAI_AUTH_SCHEME: openai,
        AWF_ANTHROPIC_AUTH_SCHEME: anthropic,
        AWF_AUTH_DATABRICKS_HOST: host,
        AWF_AUTH_DATABRICKS_CLIENT_ID: clientId,
      });
    });

    it('validates the selected scheme rather than an overridden host value', () => {
      process.env.AWF_OPENAI_AUTH_SCHEME = 'invalid scheme';
      expect(() => buildConfig(makeInputs({ additionalEnv: cliEnv }))).not.toThrow();
      expect(() => buildConfig(makeInputs({
        options: { ...makeInputs().options, envFile: 'file.env' },
      }))).not.toThrow();
      expect(() => buildConfig(makeInputs({
        additionalEnv: { ...cliEnv, AWF_OPENAI_AUTH_SCHEME: '' },
      }))).toThrow(/auth scheme/);
    });

    it('validates the selected Databricks host rather than the host environment fallback', () => {
      process.env.AWF_AUTH_DATABRICKS_HOST = 'invalid-host';
      const options = {
        ...makeInputs().options,
        authType: 'github-oidc', authProvider: 'databricks', authOidcAudience: 'audience',
      };
      const config = buildConfig(makeInputs({ options, additionalEnv: cliEnv }));
      expect(resolveDatabricksOidcHost(config)?.origin).toBe(cliEnv.AWF_AUTH_DATABRICKS_HOST);
      const invalid = buildConfig(makeInputs({
        options,
        additionalEnv: { ...cliEnv, AWF_AUTH_DATABRICKS_HOST: '' },
      }));
      expect(() => resolveDatabricksOidcHost(invalid)).toThrow(/Invalid Databricks host/);
    });

    it('does not replace an explicitly empty Databricks client ID with the host value', () => {
      const config = buildConfig(makeInputs({
        additionalEnv: { ...cliEnv, AWF_AUTH_DATABRICKS_CLIENT_ID: '' },
      }));
      expect(apiProxyEnvTestHelpers.buildOidcEnv(config).AWF_AUTH_DATABRICKS_CLIENT_ID).toBe('');
    });
  });

  describe('API key resolution from environment', () => {
    it('should read OPENAI_API_KEY from process.env', () => {
      process.env.OPENAI_API_KEY = 'sk-test-openai';
      const config = buildConfig(makeInputs());
      expect(config.openaiApiKey).toBe('sk-test-openai');
    });

    it('should read ANTHROPIC_API_KEY from process.env', () => {
      process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
      const config = buildConfig(makeInputs());
      expect(config.anthropicApiKey).toBe('sk-ant-test');
    });

    it('should read GEMINI_API_KEY from process.env', () => {
      process.env.GEMINI_API_KEY = 'gemini-key';
      const config = buildConfig(makeInputs());
      expect(config.geminiApiKey).toBe('gemini-key');
    });

    it('should read GOOGLE_API_KEY from process.env', () => {
      process.env.GOOGLE_API_KEY = 'google-key';
      const config = buildConfig(makeInputs());
      expect(config.googleApiKey).toBe('google-key');
    });

    it('should read COPILOT_PROVIDER_API_KEY from process.env', () => {
      process.env.COPILOT_PROVIDER_API_KEY = 'sk-byok-provider';
      const config = buildConfig(makeInputs());
      expect(config.copilotProviderApiKey).toBe('sk-byok-provider');
    });

    it('should read COPILOT_PROVIDER_TYPE from process.env', () => {
      process.env.COPILOT_PROVIDER_TYPE = 'azure';
      const config = buildConfig(makeInputs());
      expect(config.copilotProviderType).toBe('azure');
    });

    it('should read COPILOT_PROVIDER_BASE_URL from process.env', () => {
      process.env.COPILOT_PROVIDER_BASE_URL = 'https://router.example.com/v1';
      const config = buildConfig(makeInputs());
      expect(config.copilotProviderBaseUrl).toBe('https://router.example.com/v1');
    });

    it('should prefer GITHUB_TOKEN over GH_TOKEN', () => {
      process.env.GITHUB_TOKEN = 'github-token';
      process.env.GH_TOKEN = 'gh-token';
      const config = buildConfig(makeInputs());
      expect(config.githubToken).toBe('github-token');
    });

    it('should fall back to GH_TOKEN when GITHUB_TOKEN is not set', () => {
      process.env.GH_TOKEN = 'gh-token';
      const config = buildConfig(makeInputs());
      expect(config.githubToken).toBe('gh-token');
    });

    it('should set githubToken to undefined when neither env var is set', () => {
      const config = buildConfig(makeInputs());
      expect(config.githubToken).toBeUndefined();
    });
  });

  describe('auditDir and sessionStateDir env fallback', () => {
    it('should use AWF_AUDIT_DIR env var when options.auditDir is not set', () => {
      process.env.AWF_AUDIT_DIR = '/tmp/audit';
      const config = buildConfig(makeInputs());
      expect(config.auditDir).toBe('/tmp/audit');
    });

    it('should prefer options.auditDir over AWF_AUDIT_DIR', () => {
      process.env.AWF_AUDIT_DIR = '/tmp/audit';
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, auditDir: '/custom/audit' } }));
      expect(config.auditDir).toBe('/custom/audit');
    });

    it('should use AWF_SESSION_STATE_DIR env var when options.sessionStateDir is not set', () => {
      process.env.AWF_SESSION_STATE_DIR = '/tmp/state';
      const config = buildConfig(makeInputs());
      expect(config.sessionStateDir).toBe('/tmp/state');
    });
  });

  describe('API target env var fallbacks', () => {
    it('should fall back to OPENAI_API_TARGET env var', () => {
      process.env.OPENAI_API_TARGET = 'https://my-openai.example.com';
      const config = buildConfig(makeInputs());
      expect(config.openaiApiTarget).toBe('https://my-openai.example.com');
    });

    it('should prefer options.openaiApiTarget over env var', () => {
      process.env.OPENAI_API_TARGET = 'https://my-openai.example.com';
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, openaiApiTarget: 'https://override.example.com' },
      }));
      expect(config.openaiApiTarget).toBe('https://override.example.com');
    });

    it('should fall back to ANTHROPIC_API_TARGET env var', () => {
      process.env.ANTHROPIC_API_TARGET = 'https://my-anthropic.example.com';
      const config = buildConfig(makeInputs());
      expect(config.anthropicApiTarget).toBe('https://my-anthropic.example.com');
    });

    it('should fall back to GEMINI_API_TARGET env var', () => {
      process.env.GEMINI_API_TARGET = 'https://my-gemini.example.com';
      const config = buildConfig(makeInputs());
      expect(config.geminiApiTarget).toBe('https://my-gemini.example.com');
    });
  });
});
