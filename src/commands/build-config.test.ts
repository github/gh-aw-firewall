import { spyOnProcessExit } from '../test-helpers/process-exit.test-utils';
import { buildConfig } from './build-config';
import { mapAwfFileConfigToCliOptions } from '../config-mapper';
import { testHelpers as apiProxyEnvTestHelpers } from '../services/api-proxy-env-config';
import { buildMinimalBuildConfigInput as makeInputs, useBuildConfigEnv } from '../test-helpers/build-config.test-utils';
import type { ParsedCliOptions } from './parsed-cli-options';
import { collectResolvedRuntimeImages, resetRuntimeImageLedger } from '../image-resolver';

describe('buildConfig', () => {
  useBuildConfigEnv();

  it('builds only the runtime section configured by a memory option', () => {
    const inputs = makeInputs();
    const cloud = buildConfig({
      ...inputs, options: { ...inputs.options, cloudHypervisorMemoryMib: '1536' },
    }, {});
    expect(cloud.cloudHypervisor?.memoryMib).toBe(1536);
    expect(cloud.nvx).toBeUndefined();

    const nvx = buildConfig({
      ...inputs, options: { ...inputs.options, nvxMemoryMib: '2048' },
    }, {});
    expect(nvx.nvx?.memoryMib).toBe(2048);
    expect(nvx.cloudHypervisor).toBeUndefined();
  });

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
