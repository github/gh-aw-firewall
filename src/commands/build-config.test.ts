import { spyOnProcessExit } from '../test-helpers/process-exit.test-utils';
import { buildConfig } from './build-config';
import { mapAwfFileConfigToCliOptions } from '../config-mapper';
import { buildProviderTargetEnv, testHelpers as apiProxyEnvTestHelpers } from '../services/api-proxy-env-config';
import { buildMinimalBuildConfigInput } from '../test-helpers/build-config.test-utils';
import * as githubEnv from '../github-env';
import { resolveDatabricksOidcHost } from '../api-proxy-config-validation';
import { logger } from '../logger';
import type { ParsedCliOptions } from './parsed-cli-options';
import { collectResolvedRuntimeImages, resetRuntimeImageLedger } from '../image-resolver';

const makeInputs = buildMinimalBuildConfigInput;

const ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'COPILOT_GITHUB_TOKEN',
  'COPILOT_PROVIDER_API_KEY',
  'COPILOT_PROVIDER_TYPE',
  'COPILOT_PROVIDER_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'AWF_AUDIT_DIR',
  'AWF_SESSION_STATE_DIR',
  'OPENAI_API_TARGET',
  'OPENAI_API_BASE_PATH',
  'ANTHROPIC_API_TARGET',
  'ANTHROPIC_API_BASE_PATH',
  'GEMINI_API_TARGET',
  'GEMINI_API_BASE_PATH',
  'AWF_CAPTURE_BLOCKED_LLM_REQUESTS',
  'AWF_MAX_BLOCKED_CAPTURE_BYTES',
  'AWF_DEBUG_TOKENS',
  'AWF_TOKEN_LOG_DIR',
  'AWF_OPENAI_AUTH_SCHEME',
  'AWF_ANTHROPIC_AUTH_SCHEME',
  'AWF_AUTH_DATABRICKS_HOST',
  'AWF_AUTH_DATABRICKS_CLIENT_ID',
  'AWF_AUTH_TYPE',
  'AWF_AUTH_PROVIDER',
  'AWF_AUTH_OIDC_AUDIENCE',
] as const;

describe('buildConfig', () => {
  it('maps an advisory deadline to the proxy without setting a hard timeout', () => {
    const inputs = makeInputs();
    const mapped = mapAwfFileConfigToCliOptions({
      apiProxy: { steering: { deadlineMs: 1_700_000_000_000 } },
    });
    const config = buildConfig({ ...inputs, options: { ...inputs.options, ...mapped } }, {});
    expect(config.timeoutSteeringDeadlineMs).toBe(1_700_000_000_000);
    expect(config.agentTimeout).toBeUndefined();
    const env = apiProxyEnvTestHelpers.buildRateLimitEnv(config);
    expect(env.AWF_TIMEOUT_STEERING_DEADLINE_MS).toBe('1700000000000');
    expect(env.AWF_AGENT_RUNTIME_START_FILE).toBe('/var/log/api-proxy/agent-runtime/host-started-at-ms');
    expect(env.AWF_AGENT_TIMEOUT_MINUTES).toBeUndefined();
  });

  it('maps the trusted filesystem socket-directory contract into runtime configuration', () => {
    const inputs = makeInputs();
    const mapped = mapAwfFileConfigToCliOptions({
      filesystem: { privateHostSocketDirs: ['/run/private-broker'] },
    });
    const config = buildConfig({
      ...inputs, options: { ...inputs.options, ...mapped },
    }, {});
    expect(config.privateHostSocketDirs).toEqual(['/run/private-broker']);
  });

  it('accepts raw CLI and mapped numeric options while using separately validated values', () => {
    const options: ParsedCliOptions = {
      ...makeInputs().options,
      dnsServers: '1.1.1.1,8.8.8.8',
      dnsOverHttps: true,
      upstreamProxy: 'http://proxy.example.com:3128',
      pidsLimit: '1000',
      agentTimeout: '30',
      maxAiCredits: '20K',
      defaultModelMultiplier: '1.5',
      maxModelMultiplierCap: 2,
      maxRuns: '3',
      maxPermissionDenied: 4,
      maxCacheMisses: '5',
      maxGithubApiPointsRest: '100',
      maxGithubApiPointsGraphql: 200,
      maxNumToolCalls: '300',
    };
    const config = buildConfig(makeInputs({
      options,
      dnsServers: ['1.1.1.1', '8.8.8.8'],
      dnsOverHttps: 'https://dns.example.com/dns-query',
      pidsLimit: 1000,
      maxAiCredits: 20000,
      defaultModelMultiplier: 1.5,
      maxModelMultiplierCap: 2,
      maxRuns: 3,
      maxPermissionDenied: 4,
      maxCacheMisses: 5,
    }), {});

    expect(config).toMatchObject({
      dnsServers: ['1.1.1.1', '8.8.8.8'],
      dnsOverHttps: 'https://dns.example.com/dns-query',
      pidsLimit: 1000,
      maxAiCredits: 20000,
      defaultModelMultiplier: 1.5,
      maxModelMultiplierCap: 2,
      maxRuns: 3,
      maxPermissionDenied: 4,
      maxCacheMisses: 5,
      maxGithubApiPointsRest: 100,
      maxGithubApiPointsGraphql: 200,
      maxNumToolCalls: 300,
    });
  });

  it('preserves declared guest input directories without changing the engine command', () => {
    const config = buildConfig(makeInputs({
      options: { ...makeInputs().options, inputDir: ['/guest/inputs', '/guest/prompts'] },
      agentCommand: 'copilot --add-dir /guest/inputs',
    }));
    expect(config.inputDirs).toEqual(['/guest/inputs', '/guest/prompts']);
    expect(config.agentCommand).toBe('copilot --add-dir /guest/inputs');
  });

  it('inherits the primary backend while retaining its original CLI selection', () => {
    const config = buildConfig(makeInputs({
      options: {
        ...makeInputs().options,
        containerRuntime: 'cloud-hypervisor',
        enclaves: [
          { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
        ],
      },
    }));
    expect(config.containerRuntime).toBe('cloud-hypervisor');
    expect(config.enclaves?.executors.script.runtime).toBe('cloud-hypervisor');
  });

  it('defaults an omitted browser image to the release-pinned browser runner', () => {
    const digest = `sha256:${'c'.repeat(64)}`;
    const config = buildConfig(makeInputs({
      options: {
        ...makeInputs().options,
        containerRuntime: 'cloud-hypervisor',
        imageTag: `0.30.1,browser-runner=${digest}`,
        enclaves: [{
          server: {
            image: `ghcr.io/example/app@sha256:${'a'.repeat(64)}`,
            port: 8080,
            healthcheck: '/health',
            browser: {},
          },
        }],
      },
    }));
    expect(config.enclaves?.server?.browser?.image)
      .toBe(`ghcr.io/github/gh-aw-firewall/browser-runner:0.30.1@${digest}`);
  });

  it('enforces and records the browser runner role in manifest mode', () => {
    const runner = `ghcr.io/example/browser:stable@sha256:${'b'.repeat(64)}`;
    const server = {
      image: `ghcr.io/example/app@sha256:${'a'.repeat(64)}`,
      port: 8080,
      healthcheck: '/health',
      browser: {},
    };
    const inputs = makeInputs({
      options: {
        ...makeInputs().options,
        containerRuntime: 'cloud-hypervisor',
        images: { browserRunner: runner },
        enclaves: [{ server }],
      },
    });
    resetRuntimeImageLedger();
    const config = buildConfig(inputs);
    expect(config.enclaves?.server?.browser?.image).toBe(runner);
    expect(collectResolvedRuntimeImages(config).browserRunner).toEqual({ image: runner, source: 'explicit' });
    expect(() => buildConfig({
      ...inputs,
      options: { ...inputs.options, images: {} },
    })).toThrow(/must include "browserRunner"/);
    expect(() => buildConfig({
      ...inputs,
      options: { ...inputs.options, enclaves: [{ server: { ...server, browser: { image: runner } } }] },
    })).toThrow(/container\.images cannot be combined with enclaves\[\]\.server\.browser\.image/);
    const other = `ghcr.io/example/other:stable@sha256:${'c'.repeat(64)}`;
    expect(() => buildConfig({
      ...inputs,
      options: { ...inputs.options, enclaves: [{ server: { ...server, browser: { image: other } } }] },
    })).toThrow(/container\.images cannot be combined/);
    expect(buildConfig({
      ...inputs,
      options: { ...inputs.options, images: undefined, enclaves: [{ server: { ...server, browser: { image: other } } }] },
    }).enclaves?.server?.browser?.image).toBe(other);
    resetRuntimeImageLedger();
  });

  it.each([
    [{}, true],
    [{ steeringBudget: true }, true],
    [{ steeringBudget: false }, false],
    [{ enableTokenSteering: false, steeringBudget: false }, false],
    [{ enableTokenSteering: true }, true],
    [{ enableTokenSteering: true, steeringBudget: true }, true],
  ])('resolves budget steering from %j', (steeringOptions, expected) => {
    const config = buildConfig(makeInputs({
      options: { ...makeInputs().options, ...steeringOptions },
    }));
    expect(config.enableTokenSteering).toBe(expected);
  });

  it('exits when --enable-token-steering conflicts with --no-steering-budget', () => {
    const exitSpy = spyOnProcessExit();
    try {
      expect(() => buildConfig(makeInputs({
        options: { ...makeInputs().options, enableTokenSteering: true, steeringBudget: false },
      }))).toThrow('process.exit called');
    } finally {
      exitSpy.mockRestore();
    }
  });

  it('rejects a mixed-backend configuration during assembly', () => {
    expect(() => buildConfig(makeInputs({
      options: {
        ...makeInputs().options,
        enclaves: [
          { script: {}, runtime: 'cloud-hypervisor', repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
        ],
      },
    }))).toThrow(/primary backend "docker"/);
  });

  it('maps protected command output CLI options into the runtime config', () => {
    const config = buildConfig(makeInputs({
      options: {
        ...makeInputs().options,
        captureCommandOutput: '/var/tmp/awf-output',
        captureCommandOutputMaxBytes: '1024',
      },
    }));

    expect(config.commandOutputCaptureDir).toBe('/var/tmp/awf-output');
    expect(config.commandOutputCaptureMaxBytes).toBe(1024);
  });

  let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

  beforeEach(() => {
    jest.clearAllMocks();
    // Snapshot and clear env vars that affect the output
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    // Restore original env vars
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it.each(['minimal', 'configured'] as const)('preserves the complete %s config', (variant) => {
    const environment = jest.replaceProperty(process, 'env', variant === 'minimal' ? {} : {
      AWF_AUDIT_DIR: '/env/audit',
      AWF_SESSION_STATE_DIR: '/env/state',
      AWF_DEBUG_TOKENS: '1',
      AWF_TOKEN_LOG_DIR: ' /env/tokens ',
      AWF_CAPTURE_BLOCKED_LLM_REQUESTS: 'redacted',
      AWF_MAX_BLOCKED_CAPTURE_BYTES: '2048',
      OPENAI_API_TARGET: 'https://openai.example.com',
      AWF_AUTH_TYPE: 'github-oidc',
    });
    try {
      const inputs = makeInputs(variant === 'minimal' ? {} : {
        options: {
          ...makeInputs().options,
          keepContainers: true,
          tty: true,
          buildLocal: true,
          skipPull: true,
          images: { agent: 'example/agent:test' },
          envAll: true,
          excludeEnv: ['PRIVATE_VALUE'],
          inputDir: ['/inputs'],
          filesystemAllowWrite: ['/workspace/output'],
          containerWorkdir: '/workspace',
          proxyLogsDir: '/logs/proxy',
          captureCommandOutput: '/logs/command',
          captureCommandOutputMaxBytes: '1024',
          runnerToolCachePath: '/opt/toolcache',
          enableHostAccess: true,
          networkIsolation: true,
          verifySbxEgress: true,
          topologyAttach: ['tools'],
          allowHostPorts: '8080',
          allowHostServicePorts: '9000',
          sslBump: true,
          enableDind: true,
          enableDlp: true,
          legacySecurity: true,
          enableApiProxy: true,
          apiProxyCaCert: '/certs/upstream.pem',
          copilotTokenBroker: true,
          modelFallback: { enabled: true, strategy: 'middle_power' },
          fallbackModels: ['fallback-model'],
          experimentalModelRouting: true,
          modelRouting: {
            objective: { goal: 'cost', mode: 'auto' },
            task: { conversationFile: '/conversation.json' },
          },
          requestedModel: 'requested-model',
          anthropicAutoCache: true,
          anthropicCacheTailTtl: '1h',
          claudeHostedWeb: { enabled: true, allowedDomains: ['example.com'] },
          codexHostedWeb: { enabled: false },
          geminiHostedWeb: { enabled: false },
          defaultAiCreditsPricing: { input: 3, output: 15 },
          apiProxyProviders: { custom: { models: {} } },
          modelCatalogue: { enabled: true, offline: true },
          steeringBudget: false,
          copilotByokExtraHeaders: { 'x-session': 'test-session' },
          copilotByokExtraBodyFields: { session_id: 'test-session' },
          copilotByokSessionId: 'test-session',
          copilotProviderType: 'openai',
          copilotProviderBaseUrl: 'https://provider.example.com',
          difcProxyHost: 'proxy.example.com',
          difcProxyCaCert: '/certs/difc.pem',
          maxGithubApiPointsRest: '100',
          maxGithubApiPointsGraphql: '200',
          maxNumToolCalls: '20',
          diagnosticLogs: true,
          dockerHost: 'unix:///var/run/docker.sock',
          containerRuntime: 'docker',
          runnerTopology: 'arc-dind',
          sysrootImage: 'example/sysroot:test',
          chrootBinariesSourcePath: '/binaries',
          chrootIdentityHome: '/home/agent',
          chrootIdentityUser: 'agent',
          chrootIdentityUid: '1001',
          chrootIdentityGid: 1002,
          dindPreStageDirs: true,
          dindWorkDir: '/dind',
          dindStagingImage: 'example/dind:test',
          dindStageEngineBinaryPath: '/usr/bin/engine',
          dindStageEngineBinaryTargetPath: '/usr/local/bin/engine',
          enclaveDebugPublic: true,
        },
        agentCommand: 'echo configured',
        logLevel: 'debug',
        allowedDomains: ['example.com'],
        sensitiveAllowedDomains: ['private.example.com'],
        blockedDomains: ['blocked.example.com'],
        localhostDetected: true,
        additionalEnv: { BUILD_CONFIG_TEST: 'true' },
        volumeMounts: ['/workspace:/workspace:rw'],
        upstreamProxy: { host: 'upstream.example.com', port: 3128 },
        dnsServers: ['1.1.1.1'],
        dnsServersExplicit: true,
        dnsOverHttps: 'https://dns.example.com/dns-query',
        networkSubnet: '172.29.0.0/24',
        allowedUrls: ['https://example.com/allowed'],
        memoryLimit: '2g',
        pidsLimit: 256,
        agentImage: 'act',
        modelAliases: { fast: ['test-model'] },
        allowedModels: ['test-model'],
        disallowedModels: ['blocked-model'],
        maxAiCredits: 10,
        modelMultipliers: { 'test-model': 2 },
        defaultModelMultiplier: 1,
        maxModelMultiplierCap: 5,
        maxRuns: 3,
        maxPermissionDenied: 4,
        maxCacheMisses: 5,
        resolvedCopilotApiTarget: 'https://copilot.example.com',
        resolvedCopilotApiBasePath: '/v1',
        dockerHostPathPrefix: '/host',
      });
      expect(buildConfig(inputs)).toMatchSnapshot();
    } finally {
      environment.restore();
    }
  });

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

  describe('basic config assembly', () => {
    it('should return a config with the expected allowedDomains', () => {
      const config = buildConfig(makeInputs({ allowedDomains: ['example.com', 'api.example.com'] }));
      expect(config.allowedDomains).toEqual(['example.com', 'api.example.com']);
    });

    describe('model policy fields', () => {
      it('should pass through allowedModels and disallowedModels', () => {
        const config = buildConfig(makeInputs({
          allowedModels: ['gpt-5.6-sol'],
          disallowedModels: ['gpt-5.6-luna'],
        }));
        expect(config.allowedModels).toEqual(['gpt-5.6-sol']);
        expect(config.disallowedModels).toEqual(['gpt-5.6-luna']);
      });

      it('carries pricing configuration from config-file mapping into proxy environment', () => {
        const providers = {
          anthropic: {
            models: {
              'custom-model': { cost: { input: '3e-06', output: '1.5e-05' } },
            },
          },
        };
        const defaultPricing = { input: 3, output: 15, cachedInput: 0.3 };
        const modelPricingCatalog = {
          schemaVersion: 1 as const,
          unit: 'USD_PER_1M_TOKENS' as const,
          catalogId: 'github/gh-aw/model-pricing',
          version: 'sha256:test-catalog',
          providers: {
            anthropic: {
              models: {
                'custom-model': {
                  input: 3,
                  output: 15,
                  cachedInput: 0.3,
                  cacheWrite: null,
                  reasoning: 15,
                },
              },
            },
          },
        };
        const options = mapAwfFileConfigToCliOptions({
          apiProxy: {
            providers,
            defaultAiCreditsPricing: defaultPricing,
            modelPricingCatalog,
          },
        });
        const config = buildConfig(makeInputs({ options: { ...makeInputs().options, ...options } }));
        const env = apiProxyEnvTestHelpers.buildRateLimitEnv(config);

        expect(JSON.parse(env.AWF_API_PROXY_PROVIDERS)).toEqual(providers);
        expect(JSON.parse(env.AWF_DEFAULT_AI_CREDITS_PRICING)).toEqual(defaultPricing);
        expect(JSON.parse(env.AWF_MODEL_PRICING_CATALOG)).toEqual(modelPricingCatalog);
      });
    });

    it('should set agentCommand from inputs', () => {
      const config = buildConfig(makeInputs({ agentCommand: 'curl https://api.github.com' }));
      expect(config.agentCommand).toBe('curl https://api.github.com');
    });

    it('should pass through apiProxyCaCert', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, apiProxyCaCert: '/tmp/upstream-ca.crt' },
      }));
      expect(config.apiProxyCaCert).toBe('/tmp/upstream-ca.crt');
    });

    it('should pass through task-level model routing', () => {
      const modelRouting = {
        objective: { goal: 'cost' as const, mode: 'auto' as const },
        task: { conversationFile: '/tmp/gh-aw/conversation.json' },
      };
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, experimentalModelRouting: true, modelRouting },
      }));

      expect(config.modelRouting).toEqual(modelRouting);
      expect(config.experimentalModelRouting).toBe(true);
      expect(buildConfig(makeInputs()).experimentalModelRouting).toBeUndefined();
    });

    it('should set logLevel from inputs', () => {
      const config = buildConfig(makeInputs({ logLevel: 'debug' }));
      expect(config.logLevel).toBe('debug');
    });
  });

  describe('blockedDomains handling', () => {
    it('should set blockedDomains to undefined when empty', () => {
      const config = buildConfig(makeInputs({ blockedDomains: [] }));
      expect(config.blockedDomains).toBeUndefined();
    });

    it('should set blockedDomains when non-empty', () => {
      const config = buildConfig(makeInputs({ blockedDomains: ['evil.com'] }));
      expect(config.blockedDomains).toEqual(['evil.com']);
    });
  });

  describe('additionalEnv handling', () => {
    it('should set additionalEnv to undefined when empty', () => {
      const config = buildConfig(makeInputs({ additionalEnv: {} }));
      expect(config.additionalEnv).toBeUndefined();
    });

    it('should set additionalEnv when non-empty', () => {
      const config = buildConfig(makeInputs({ additionalEnv: { FOO: 'bar' } }));
      expect(config.additionalEnv).toEqual({ FOO: 'bar' });
    });
  });

  describe('excludeEnv handling', () => {
    it('should set excludeEnv to undefined when empty array', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, excludeEnv: [] } }));
      expect(config.excludeEnv).toBeUndefined();
    });

    it('should set excludeEnv when non-empty array', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, excludeEnv: ['SECRET'] } }));
      expect(config.excludeEnv).toEqual(['SECRET']);
    });

    it('should set excludeEnv to undefined when option not set', () => {
      const config = buildConfig(makeInputs());
      expect(config.excludeEnv).toBeUndefined();
    });
  });

  describe('tty handling', () => {
    it('should default tty to false when not set', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, tty: undefined } }));
      expect(config.tty).toBe(false);
    });

    it('should set tty to true when enabled', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, tty: true } }));
      expect(config.tty).toBe(true);
    });
  });

  describe('diagnosticLogs handling', () => {
    it('should default diagnosticLogs to false when not set', () => {
      const config = buildConfig(makeInputs({ options: { ...makeInputs().options, diagnosticLogs: undefined } }));
      expect(config.diagnosticLogs).toBe(false);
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

  describe('pass-through fields', () => {
    it('should pass through volumeMounts', () => {
      const config = buildConfig(makeInputs({ volumeMounts: ['/host/path:/container/path'] }));
      expect(config.volumeMounts).toEqual(['/host/path:/container/path']);
    });

    it('should pass through filesystemAllowWrite', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          filesystemAllowWrite: ['/workspace'],
        },
      }));
      expect(config.filesystemAllowWrite).toEqual(['/workspace']);
    });

    it('should pass through upstreamProxy', () => {
      const proxy = { host: 'proxy.example.com', port: 3128 };
      const config = buildConfig(makeInputs({ upstreamProxy: proxy as any }));
      expect(config.upstreamProxy).toEqual(proxy);
    });

    it('should pass through dnsServers', () => {
      const config = buildConfig(makeInputs({ dnsServers: ['1.1.1.1', '1.0.0.1'] }));
      expect(config.dnsServers).toEqual(['1.1.1.1', '1.0.0.1']);
    });

    it('should pass through dockerHostPathPrefix', () => {
      const config = buildConfig(makeInputs({ dockerHostPathPrefix: '/host' }));
      expect(config.dockerHostPathPrefix).toBe('/host');
    });

    it('should pass through runnerToolCachePath', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, runnerToolCachePath: '/opt/hostedtoolcache' },
      }));
      expect(config.runnerToolCachePath).toBe('/opt/hostedtoolcache');
    });

    it('should pass through runnerTopology', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, runnerTopology: 'arc-dind' },
      }));
      expect(config.runnerTopology).toBe('arc-dind');
    });

    it('should pass through sysrootImage', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, sysrootImage: 'ghcr.io/my-org/sysroot:v1' },
      }));
      expect(config.sysrootImage).toBe('ghcr.io/my-org/sysroot:v1');
    });

    it('should pass through chroot identity fields', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          chrootIdentityHome: '/tmp/gh-aw/home',
          chrootIdentityUser: 'runner',
          chrootIdentityUid: '1001',
          chrootIdentityGid: '1001',
        },
      }));
      expect(config.chrootIdentity).toEqual({
        home: '/tmp/gh-aw/home',
        user: 'runner',
        uid: 1001,
        gid: 1001,
      });
    });

    it('should pass through chroot binaries source path', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          chrootBinariesSourcePath: '/tmp/gh-aw/runner-bin',
        },
      }));
      expect(config.chrootBinariesSourcePath).toBe('/tmp/gh-aw/runner-bin');
    });

    it('should ignore non-positive chroot identity uid/gid values', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          chrootIdentityUid: '0',
          chrootIdentityGid: '-1',
        },
      }));
      expect(config.chrootIdentity).toBeUndefined();
    });

    it('should pass through dind bootstrap fields', () => {
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          dindPreStageDirs: true,
          dindWorkDir: '/tmp/gh-aw',
          dindStagingImage: 'ghcr.io/github/gh-aw-firewall/agent:latest',
          dindStageEngineBinaryPath: '/usr/local/bin/copilot',
          dindStageEngineBinaryTargetPath: '/usr/local/bin/copilot',
        },
      }));
      expect(config.dind).toEqual({
        preStageDirs: true,
        workDir: '/tmp/gh-aw',
        stagingImage: 'ghcr.io/github/gh-aw-firewall/agent:latest',
        stageEngineBinary: {
          path: '/usr/local/bin/copilot',
          targetPath: '/usr/local/bin/copilot',
        },
      });
    });

    it('should pass through modelAliases', () => {
      const aliases = { 'gpt-4': ['gpt-4-turbo'] };
      const config = buildConfig(makeInputs({ modelAliases: aliases }));
      expect(config.modelAliases).toEqual(aliases);
    });

    it('should pass through resolvedCopilotApiTarget', () => {
      const config = buildConfig(makeInputs({ resolvedCopilotApiTarget: 'https://copilot.example.com' }));
      expect(config.copilotApiTarget).toBe('https://copilot.example.com');
    });

    it.each(['copilot', 'threat-detect --engine copilot'])('preserves BYOM headers for %s', (agentCommand) => {
      const extraHeaders = { 'x-example-registration-id': 'run-42' };
      const mapped = mapAwfFileConfigToCliOptions({
        apiProxy: { targets: { copilot: { extraHeaders } } },
      });
      const config = buildConfig(makeInputs({
        agentCommand,
        options: { ...makeInputs().options, ...mapped, enableApiProxy: true },
      }), {
        COPILOT_PROVIDER_TYPE: 'openai',
        COPILOT_PROVIDER_BASE_URL: 'https://gateway.example.com/openai/',
      });
      expect(config.copilotByokExtraHeaders).toEqual(extraHeaders);
      expect(buildProviderTargetEnv(config).AWF_BYOK_EXTRA_HEADERS).toBe(JSON.stringify(extraHeaders));
    });

    it('should pass through copilotByokExtraBodyFields', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, copilotByokExtraBodyFields: { session_id: 'run-42' } },
      }));
      expect(config.copilotByokExtraBodyFields).toEqual({ session_id: 'run-42' });
    });

    it('should pass through copilotByokSessionId', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, copilotByokSessionId: 'run-42' },
      }));
      expect(config.copilotByokSessionId).toBe('run-42');
    });

    it('should prefer config options over COPILOT_PROVIDER_TYPE/BASE_URL env vars', () => {
      process.env.COPILOT_PROVIDER_TYPE = 'env-type';
      process.env.COPILOT_PROVIDER_BASE_URL = 'https://env-router.example.com/v1';
      const config = buildConfig(makeInputs({
        options: {
          ...makeInputs().options,
          copilotProviderType: 'azure',
          copilotProviderBaseUrl: 'https://config-router.example.com/v1',
        },
      }));
      expect(config.copilotProviderType).toBe('azure');
      expect(config.copilotProviderBaseUrl).toBe('https://config-router.example.com/v1');
    });

    it.each(['summary', 'redacted', 'full'])('should ignore and warn about environment capture mode %s', (mode) => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        process.env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS = mode;
        const config = buildConfig(makeInputs());
        expect(config.captureBlockedRequests).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
          'Ignoring AWF_CAPTURE_BLOCKED_LLM_REQUESTS because blocked-request capture now requires explicit --capture-blocked-requests opt-in.',
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('should not log an invalid environment capture value', () => {
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        process.env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS = 'sensitive-invalid-value';
        const config = buildConfig(makeInputs());
        expect(config.captureBlockedRequests).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(
          'Ignoring invalid AWF_CAPTURE_BLOCKED_LLM_REQUESTS value. Valid values are: summary, redacted, full.',
        );
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('sensitive-invalid-value'));
      } finally {
        warn.mockRestore();
      }
    });

    it('should prefer options.captureBlockedRequests over AWF_CAPTURE_BLOCKED_LLM_REQUESTS', () => {
      process.env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS = 'summary';
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, captureBlockedRequests: 'full' },
      }));
      expect(config.captureBlockedRequests).toBe('full');
    });

    it('should leave captureBlockedRequests undefined when neither option nor env var is set', () => {
      const config = buildConfig(makeInputs());
      expect(config.captureBlockedRequests).toBeUndefined();
    });

    it('should read AWF_MAX_BLOCKED_CAPTURE_BYTES from process.env', () => {
      process.env.AWF_MAX_BLOCKED_CAPTURE_BYTES = '500000';
      const config = buildConfig(makeInputs());
      expect(config.maxCapturedBytes).toBe(500000);
    });

    it('should prefer options.maxCapturedBytes over AWF_MAX_BLOCKED_CAPTURE_BYTES', () => {
      process.env.AWF_MAX_BLOCKED_CAPTURE_BYTES = '100000';
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, maxCapturedBytes: 250000 },
      }));
      expect(config.maxCapturedBytes).toBe(250000);
    });

    it('should leave maxCapturedBytes undefined when neither option nor env var is set', () => {
      const config = buildConfig(makeInputs());
      expect(config.maxCapturedBytes).toBeUndefined();
    });
  });

  describe('debugTokens via AWF_DEBUG_TOKENS', () => {
    it('should set debugTokens true when AWF_DEBUG_TOKENS=1', () => {
      process.env.AWF_DEBUG_TOKENS = '1';
      const config = buildConfig(makeInputs());
      expect(config.debugTokens).toBe(true);
    });

    it('should leave debugTokens undefined when AWF_DEBUG_TOKENS is not set', () => {
      const config = buildConfig(makeInputs());
      expect(config.debugTokens).toBeUndefined();
    });

    it('should leave debugTokens undefined for non-1 AWF_DEBUG_TOKENS', () => {
      process.env.AWF_DEBUG_TOKENS = '0';
      const config = buildConfig(makeInputs());
      expect(config.debugTokens).toBeUndefined();
    });
  });

  describe('resolveLegacySecurity (via options)', () => {
    it('should set legacySecurity true when --legacy-security is passed', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, legacySecurity: true },
      }));
      expect(config.legacySecurity).toBe(true);
    });

    it('should leave legacySecurity undefined when --legacy-security is not passed', () => {
      const config = buildConfig(makeInputs());
      expect(config.legacySecurity).toBeUndefined();
    });

    it('should map deprecated --security-mode compat to legacySecurity true', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, securityMode: 'compat' },
      }));
      expect(config.legacySecurity).toBe(true);
    });

    it('should leave legacySecurity undefined for deprecated --security-mode strict', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, securityMode: 'strict' },
      }));
      expect(config.legacySecurity).toBeUndefined();
    });

    it('should prefer --legacy-security over deprecated --security-mode', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, legacySecurity: true, securityMode: 'strict' },
      }));
      // --legacy-security takes precedence over deprecated --security-mode
      expect(config.legacySecurity).toBe(true);
    });

    it('should treat explicit --legacy-security false as undefined', () => {
      const config = buildConfig(makeInputs({
        options: { ...makeInputs().options, legacySecurity: false },
      }));
      expect(config.legacySecurity).toBeUndefined();
    });
  });

  it('normalizes unified enclave config into the wrapper config', () => {
    const config = buildConfig(makeInputs({
      options: {
        ...makeInputs().options,
        enclaves: [
          { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
        ],
      },
    }));
    expect(config.enclaves).toMatchObject({
      enabled: true,
      privateRepos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      executors: {
        script: { enabled: true, network: 'none' },
        agent: { enabled: false, network: 'api-proxy-only' },
      },
    });
  });
});
