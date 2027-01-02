import { baseConfig, withEnv } from './service-test-setup.test-utils';
import { mockNetworkConfigWithProxy as networkConfig } from './api-proxy-service.test-utils';
import { buildApiProxyBaseEnv, testHelpers } from './api-proxy-env-config';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('../test-helpers/mock-execa.test-utils').execaMockFactory());

const {
  buildProviderRoutingEnv,
  buildProxyRoutingEnv,
  buildModelPolicyEnv,
} = testHelpers;

describe('buildProviderRoutingEnv', () => {
  it('strips scheme from Copilot API target', () => {
    const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test', copilotApiTarget: 'https://api.githubcopilot.com' });
    expect(env.COPILOT_API_TARGET).toBe('api.githubcopilot.com');
  });

  it('forwards GITHUB_SERVER_URL from process.env when set', () => {
    withEnv({ GITHUB_SERVER_URL: 'https://github.mycompany.com' }, () => {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.GITHUB_SERVER_URL).toBe('https://github.mycompany.com');
    });
  });

  it('omits GITHUB_SERVER_URL when not set', () => {
    withEnv({ GITHUB_SERVER_URL: undefined }, () => {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.GITHUB_SERVER_URL).toBeUndefined();
    });
  });

  it('forwards AWF_PLATFORM_TYPE when set on config', () => {
    const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test', platformType: 'ghec' });
    expect(env.AWF_PLATFORM_TYPE).toBe('ghec');
  });

  it('forwards GITHUB_API_URL from process.env when set', () => {
    withEnv({ GITHUB_API_URL: 'https://api.mycompany.ghe.com' }, () => {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.GITHUB_API_URL).toBe('https://api.mycompany.ghe.com');
    });
  });

  it('forwards GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT from process.env when set', () => {
    withEnv({ GITHUB_RUN_ID: '12345', GITHUB_RUN_ATTEMPT: '2' }, () => {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.GITHUB_RUN_ID).toBe('12345');
      expect(env.GITHUB_RUN_ATTEMPT).toBe('2');
    });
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
    withEnv({ [key]: '  owner/repo  ' }, () => {
      expect(buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' })[key]).toBe('owner/repo');
    });
    for (const value of ['   ', undefined]) {
      withEnv({ [key]: value }, () => {
        expect(buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' })[key]).toBeUndefined();
      });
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
    withEnv({ OPENAI_ENDPOINT_OVERRIDE: '  https://secret-router.example.com/internal/path  ' }, () => {
      const env = buildProviderRoutingEnv({ ...baseConfig, workDir: '/tmp/awf-test' });
      expect(env.OPENAI_ENDPOINT_OVERRIDE).toBe('https://secret-router.example.com/internal/path');
    });
  });

  it('routes a secret-backed base URL (openaiBaseUrlEnv) to the sidecar target and base path', () => {
    withEnv({ CODEX_LB_BASE_URL: 'https://lb.internal.example.com/v1' }, () => {
      const env = buildProviderRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        openaiBaseUrlEnv: 'CODEX_LB_BASE_URL',
      });
      expect(env.OPENAI_API_TARGET).toBe('lb.internal.example.com');
      expect(env.OPENAI_API_BASE_PATH).toBe('/v1');
      expect(env.AWF_SENSITIVE_OPENAI_TARGET).toBe('lb.internal.example.com');
    });
  });

  it('fails fast when the configured openaiBaseUrlEnv variable is unset', () => {
    withEnv({ CODEX_LB_BASE_URL: undefined }, () => {
      expect(() => buildProviderRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        openaiBaseUrlEnv: 'CODEX_LB_BASE_URL',
      })).toThrow(/is not set/);
    });
  });

  it('prefers OPENAI_ENDPOINT_OVERRIDE from additionalEnv over process.env', () => {
    withEnv({ OPENAI_ENDPOINT_OVERRIDE: 'https://process-env-router.example.com' }, () => {
      const env = buildProviderRoutingEnv({
        ...baseConfig,
        workDir: '/tmp/awf-test',
        additionalEnv: { OPENAI_ENDPOINT_OVERRIDE: 'https://additional-env-router.example.com' },
      });
      expect(env.OPENAI_ENDPOINT_OVERRIDE).toBe('https://additional-env-router.example.com');
    });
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

describe('buildModelPolicyEnv', () => {
  it('trims the host cyber program and honors empty explicit overrides', () => {
    const key = 'AWF_OPENAI_CYBER_ACCESS_PROGRAM';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-cyber-env-'));
    try {
      withEnv({ [key]: '  daybreak_blue  ' }, () => {
        const config = { ...baseConfig, workDir: '/tmp/awf-test' };
        expect(buildModelPolicyEnv(config)[key]).toBe('daybreak_blue');
        expect(buildModelPolicyEnv({ ...config, additionalEnv: { [key]: '' } })[key]).toBeUndefined();
        const envFile = path.join(dir, 'env');
        fs.writeFileSync(envFile, `${key}=\n`);
        expect(buildModelPolicyEnv({ ...config, envFile })[key]).toBeUndefined();
        expect(buildModelPolicyEnv({ ...config, envFile, additionalEnv: { [key]: 'daybreak_blue' } })[key])
          .toBe('daybreak_blue');
      });
    } finally {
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
