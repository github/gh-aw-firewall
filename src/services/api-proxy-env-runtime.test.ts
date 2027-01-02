import { baseConfig } from './service-test-setup.test-utils';
import { mockNetworkConfigWithProxy as networkConfig } from './api-proxy-service.test-utils';
import { buildApiProxyBaseEnv, testHelpers } from './api-proxy-env-config';

// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('../test-helpers/mock-execa.test-utils').execaMockFactory());

const {
  buildOtelEnv,
  buildRateLimitEnv,
  resolveApiProxyShutdownTimeoutMs,
} = testHelpers;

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
