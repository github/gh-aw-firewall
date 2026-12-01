import { mapAwfFileConfigToCliOptions } from './config-mapper';

describe('mapAwfFileConfigToCliOptions', () => {
  it('maps Databricks OIDC and static adapter auth schemes', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        auth: {
          type: 'github-oidc',
          provider: 'databricks',
          databricksHost: 'https://workspace.cloud.databricks.com',
          databricksClientId: 'service-principal',
          oidcAudience: 'workspace-audience',
        },
        targets: {
          openai: { authHeader: 'Authorization', authScheme: 'Bearer' },
          anthropic: { authHeader: 'Authorization', authScheme: 'Bearer' },
        },
      },
    });
    expect(result).toMatchObject({
      authType: 'github-oidc',
      authProvider: 'databricks',
      authDatabricksHost: 'https://workspace.cloud.databricks.com',
      authDatabricksClientId: 'service-principal',
      authOidcAudience: 'workspace-audience',
      openaiApiAuthHeader: 'Authorization',
      openaiApiAuthScheme: 'Bearer',
      anthropicApiAuthHeader: 'Authorization',
      anthropicApiAuthScheme: 'Bearer',
    });
    const unset = mapAwfFileConfigToCliOptions({});
    expect(unset.authDatabricksHost).toBeUndefined();
    expect(unset.authDatabricksClientId).toBeUndefined();
    expect(unset.openaiApiAuthScheme).toBeUndefined();
    expect(unset.anthropicApiAuthScheme).toBeUndefined();
  });

  it.each([-1, 0])('omits a disabled AI-credit budget of %s', (maxAiCredits) => {
    expect(mapAwfFileConfigToCliOptions({ apiProxy: { maxAiCredits } }).maxAiCredits).toBeUndefined();
  });

  it.each([undefined, 0.5, 10000, 10001, -2])('preserves other AI-credit budget values (%s)', (maxAiCredits) => {
    expect(mapAwfFileConfigToCliOptions({ apiProxy: { maxAiCredits } }).maxAiCredits).toBe(maxAiCredits);
  });

  it('maps explicit runtime catalogue controls without changing egress', () => {
    const modelCatalogue = { enabled: true, offline: true, maxAgeSeconds: 60 };
    const result = mapAwfFileConfigToCliOptions({ apiProxy: { modelCatalogue } });
    expect(result.modelCatalogue).toEqual(modelCatalogue);
    expect(result.allowDomains).toBeUndefined();
  });
  it('maps the versioned model pricing catalog to API proxy options', () => {
    const catalog = {
      schemaVersion: 1 as const,
      unit: 'USD_PER_1M_TOKENS' as const,
      catalogId: 'github/gh-aw/model-pricing',
      version: 'sha256:catalog-v1',
      providers: {
        copilot: {
          models: {
            'gpt-6.1-sol': {
              input: 10,
              output: 50,
              cachedInput: 1,
              cacheWrite: null,
              reasoning: 50,
            },
          },
        },
      },
    };

    expect(mapAwfFileConfigToCliOptions({ apiProxy: { modelPricingCatalog: catalog } })
      .modelPricingCatalog).toEqual(catalog);
  });

  it('maps nested config values to CLI option names', () => {
    const result = mapAwfFileConfigToCliOptions({
      network: { allowDomains: ['github.com', 'api.github.com'], dnsServers: ['1.1.1.1', '1.0.0.1'] },
      apiProxy: { enabled: true, targets: { anthropic: { host: 'api.anthropic.com', basePath: '/anthropic' } } },
      container: { agentTimeout: 15, containerWorkDir: '/workspace' },
      rateLimiting: { enabled: false, requestsPerMinute: 60 },
    });

    expect(result.allowDomains).toBe('github.com,api.github.com');
    expect(result.dnsServers).toBe('1.1.1.1,1.0.0.1');
    // enableApiProxy is no longer mapped — API proxy is always on (#6207)
    expect(result.enableApiProxy).toBeUndefined();
    expect(result.anthropicApiTarget).toBe('api.anthropic.com');
    expect(result.anthropicApiBasePath).toBe('/anthropic');
    expect(result.agentTimeout).toBe('15');
    expect(result.containerWorkdir).toBe('/workspace');
    expect(result.rateLimit).toBe(false);
    expect(result.rateLimitRpm).toBe('60');
  });

  it('maps network-isolation, sbx egress verification, and topology-attach', () => {
    const result = mapAwfFileConfigToCliOptions({
      network: {
        isolation: true,
        verifySbxEgress: true,
        topologyAttach: ['mcp-gateway', 'difc-proxy'],
      },
    });

    expect(result.networkIsolation).toBe(true);
    expect(result.verifySbxEgress).toBe(true);
    expect(result.topologyAttach).toEqual(['mcp-gateway', 'difc-proxy']);
  });

  it.each([undefined, []])('does not populate an empty agent allowlist for a gateway (%j)', (allowDomains) => {
    const result = mapAwfFileConfigToCliOptions({
      network: {
        allowDomains,
        isolation: true,
        topologyAttach: ['mcp-gateway'],
      },
    });

    expect(result.allowDomains).toBeUndefined();
    expect(result.topologyAttach).toEqual(['mcp-gateway']);
  });

  it('maps filesystem.allowWrite without collapsing an empty boundary', () => {
    expect(mapAwfFileConfigToCliOptions({
      filesystem: { allowWrite: ['/workspace', '/tmp/gh-aw/agent'] },
    }).filesystemAllowWrite).toEqual(['/workspace', '/tmp/gh-aw/agent']);
    expect(mapAwfFileConfigToCliOptions({
      filesystem: { allowWrite: [] },
    }).filesystemAllowWrite).toEqual([]);
  });

  it('maps filesystem.privateHostSocketDirs to the repeatable CLI option', () => {
    expect(mapAwfFileConfigToCliOptions({
      filesystem: { privateHostSocketDirs: ['/run/private-broker'] },
    }).privateHostSocketDir).toEqual(['/run/private-broker']);
  });

  it('returns undefined for unset optional fields', () => {
    const result = mapAwfFileConfigToCliOptions({});

    expect(result.allowDomains).toBeUndefined();
    expect(result.blockDomains).toBeUndefined();
    expect(result.dnsServers).toBeUndefined();
    expect(result.upstreamProxy).toBeUndefined();
    expect(result.networkIsolation).toBeUndefined();
    expect(result.verifySbxEgress).toBeUndefined();
    expect(result.topologyAttach).toBeUndefined();
    expect(result.enableApiProxy).toBeUndefined();
    expect(result.sslBump).toBeUndefined();
    expect(result.rateLimit).toBeUndefined();
  });

  it('maps all API proxy target fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        targets: {
          openai: { host: 'api.openai.com', basePath: '/v1' },
          copilot: {
            host: 'api.githubcopilot.com',
            extraHeaders: { 'x-session-id': 'run-42' },
            extraBodyFields: { session_id: 'run-42' },
            sessionId: 'run-42',
          },
          gemini: { host: 'generativelanguage.googleapis.com', basePath: '/v1beta' },
          vertex: { host: 'us-central1-aiplatform.googleapis.com', basePath: '/v1' },
        },
      },
    });

    expect(result.openaiApiTarget).toBe('api.openai.com');
    expect(result.openaiApiBasePath).toBe('/v1');
    expect(result.copilotApiTarget).toBe('api.githubcopilot.com');
    expect(result.copilotByokExtraHeaders).toEqual({ 'x-session-id': 'run-42' });
    expect(result.copilotByokExtraBodyFields).toEqual({ session_id: 'run-42' });
    expect(result.copilotByokSessionId).toBe('run-42');
    expect(result.geminiApiTarget).toBe('generativelanguage.googleapis.com');
    expect(result.geminiApiBasePath).toBe('/v1beta');
    expect(result.vertexApiTarget).toBe('us-central1-aiplatform.googleapis.com');
    expect(result.vertexApiBasePath).toBe('/v1');
  });

  it('maps apiProxy.targets.openai.baseUrlEnv to openaiBaseUrlEnv', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: { targets: { openai: { baseUrlEnv: 'CODEX_LB_BASE_URL' } } },
    });

    expect(result.openaiBaseUrlEnv).toBe('CODEX_LB_BASE_URL');
  });

  it('preserves routing candidate models, endpoints, and effort constraints in the routed config', () => {
    const candidateModels = ['gpt-5.6-luna'];
    const endpoints = ['/responses' as const];
    const supportedEfforts = ['low' as const, 'medium' as const, 'high' as const];
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        routing: {
          candidateModels,
          endpoints,
          supportedEfforts,
          allowNoEffort: false,
          objective: { goal: 'cost', mode: 'balanced' },
          task: { conversationFile: '/tmp/conversation.json' },
        },
      },
    });

    expect(result.modelRouting).toMatchObject({
      candidateModels,
      endpoints,
      supportedEfforts,
      allowNoEffort: false,
    });
  });

  it('maps authHeader fields for openai and anthropic targets', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        targets: {
          openai: { host: 'azure-openai.internal', authHeader: 'api-key' },
          anthropic: { host: 'anthropic-gw.internal', authHeader: 'api-key' },
        },
      },
    });

    expect(result.openaiApiAuthHeader).toBe('api-key');
    expect(result.anthropicApiAuthHeader).toBe('api-key');
  });

  it('leaves authHeader undefined when not set', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        targets: {
          openai: { host: 'api.openai.com' },
          anthropic: { host: 'api.anthropic.com' },
        },
      },
    });

    expect(result.openaiApiAuthHeader).toBeUndefined();
    expect(result.anthropicApiAuthHeader).toBeUndefined();
  });

  it('maps antigravity target fields to existing gemini runtime options', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        targets: {
          antigravity: { host: 'gateway.google.com', basePath: '/v1alpha' },
        },
      },
    });

    expect(result.geminiApiTarget).toBe('gateway.google.com');
    expect(result.geminiApiBasePath).toBe('/v1alpha');
  });

  it('prefers antigravity target fields when both antigravity and gemini are set', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        targets: {
          gemini: { host: 'generativelanguage.googleapis.com', basePath: '/v1beta' },
          antigravity: { host: 'gateway.google.com', basePath: '/v1alpha' },
        },
      },
    });

    expect(result.geminiApiTarget).toBe('gateway.google.com');
    expect(result.geminiApiBasePath).toBe('/v1alpha');
  });

  it('falls back to gemini fields when antigravity only overrides one field', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        targets: {
          gemini: { host: 'generativelanguage.googleapis.com', basePath: '/v1beta' },
          antigravity: { host: 'gateway.google.com' },
        },
      },
    });

    expect(result.geminiApiTarget).toBe('gateway.google.com');
    expect(result.geminiApiBasePath).toBe('/v1beta');
  });

  it('maps anthropicAutoCache and anthropicCacheTailTtl fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        anthropicAutoCache: true,
        anthropicCacheTailTtl: '1h',
      },
    });
    expect(result.anthropicAutoCache).toBe(true);
    expect(result.anthropicCacheTailTtl).toBe('1h');
  });

  it('maps task-level model routing fields', () => {
    const routing = {
      provider: 'anthropic' as const,
      objective: { goal: 'cost' as const, mode: 'robust' as const },
      task: { conversationFile: '/tmp/gh-aw/conversation.json' },
    };

    const result = mapAwfFileConfigToCliOptions({
      experimental: { modelRouting: true },
      apiProxy: { routing },
    });

    expect(result.modelRouting).toEqual(routing);
    expect(result.experimentalModelRouting).toBe(true);
    expect(mapAwfFileConfigToCliOptions({ experimental: { modelRouting: false } }).experimentalModelRouting).toBe(false);
    expect(mapAwfFileConfigToCliOptions({}).experimentalModelRouting).toBeUndefined();
  });

  it('maps AI-credit and model multiplier settings', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        maxAiCredits: 1.2,
        providers: {
          anthropic: {
            models: {
              'custom-model': { cost: { input: '3e-06', output: '1.5e-05' } },
            },
          },
        },
        modelMultipliers: {
          'gpt-4o': 2,
          'claude-sonnet-4': 1.5,
        },
        defaultModelMultiplier: 27,
        enableTokenSteering: true,
      },
    });
    expect(result.maxAiCredits).toBe(1.2);
    expect(result.apiProxyProviders).toEqual({
      anthropic: {
        models: {
          'custom-model': { cost: { input: '3e-06', output: '1.5e-05' } },
        },
      },
    });
    expect(result.modelMultipliers).toEqual({
      'gpt-4o': 2,
      'claude-sonnet-4': 1.5,
    });
    expect(result.defaultModelMultiplier).toBe(27);
    expect(result.steeringBudget).toBe(true);
  });

  it('maps apiProxy.steering.budget to steeringBudget', () => {
    expect(mapAwfFileConfigToCliOptions({ apiProxy: { steering: { budget: true } } }).steeringBudget).toBe(true);
    expect(mapAwfFileConfigToCliOptions({ apiProxy: { steering: { budget: false } } }).steeringBudget).toBe(false);
    expect(mapAwfFileConfigToCliOptions({ apiProxy: {} }).steeringBudget).toBeUndefined();
  });

  it('maps maxTurns field', () => {
    const result = mapAwfFileConfigToCliOptions({ apiProxy: { maxTurns: 42 } });
    expect(result.maxRuns).toBe(42);
  });

  it('maps maxPermissionDenied field', () => {
    const result = mapAwfFileConfigToCliOptions({ apiProxy: { maxPermissionDenied: 3 } });
    expect(result.maxPermissionDenied).toBe(3);
  });

  it('maps maxCacheMisses field', () => {
    const result = mapAwfFileConfigToCliOptions({ apiProxy: { maxCacheMisses: 3 } });
    expect(result.maxCacheMisses).toBe(3);
  });

  it('maps requestedModel field', () => {
    const result = mapAwfFileConfigToCliOptions({ apiProxy: { requestedModel: 'gpt-4o' } });
    expect(result.requestedModel).toBe('gpt-4o');
  });

  it('maps modelFallback field', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: { modelFallback: { enabled: false, strategy: 'middle_power' } },
    });
    expect(result.modelFallback).toEqual({ enabled: false, strategy: 'middle_power' });
  });

  it('maps fallbackModels field', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: { fallbackModels: ['gpt-5.4', 'claude-sonnet-4.6'] },
    });
    expect(result.fallbackModels).toEqual(['gpt-5.4', 'claude-sonnet-4.6']);
  });

  it('maps modelFallback.excludeEngines field', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        modelFallback: { enabled: true, strategy: 'middle_power', excludeEngines: ['openai', 'copilot'] },
      },
    });
    expect(result.modelFallback).toEqual({
      enabled: true,
      strategy: 'middle_power',
      excludeEngines: ['openai', 'copilot'],
    });
  });

  it('maps allowedModels and disallowedModels fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        allowedModels: ['gpt-5.6-sol'],
        disallowedModels: ['gpt-5.6-luna'],
      },
    });
    expect(result.allowedModels).toEqual(['gpt-5.6-sol']);
    expect(result.disallowedModels).toEqual(['gpt-5.6-luna']);
  });

  it('maps modelRouter fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        modelRouter: {
          providerType: 'azure',
          baseUrl: 'https://example-resource.openai.azure.com/openai/deployments/test',
        },
      },
    });
    expect(result.copilotProviderType).toBe('azure');
    expect(result.copilotProviderBaseUrl).toBe('https://example-resource.openai.azure.com/openai/deployments/test');
  });

  it('leaves maxRuns undefined when maxTurns is not set', () => {
    const result = mapAwfFileConfigToCliOptions({});
    expect(result.maxRuns).toBeUndefined();
  });

  it('leaves maxPermissionDenied undefined when not set', () => {
    const result = mapAwfFileConfigToCliOptions({});
    expect(result.maxPermissionDenied).toBeUndefined();
  });

  it('leaves maxCacheMisses undefined when not set', () => {
    const result = mapAwfFileConfigToCliOptions({});
    expect(result.maxCacheMisses).toBeUndefined();
  });

  it('leaves anthropicAutoCache and anthropicCacheTailTtl undefined when not set', () => {
    const result = mapAwfFileConfigToCliOptions({});
    expect(result.anthropicAutoCache).toBeUndefined();
    expect(result.anthropicCacheTailTtl).toBeUndefined();
  });

  it('maps security fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      security: {
        sslBump: true,
        enableDlp: false,
        enableHostAccess: true,
        allowHostPorts: ['8080', '9090'],
        allowHostServicePorts: '5432',
        difcProxy: { host: 'proxy.example.com', caCert: '/path/ca.crt' },
      },
    });

    expect(result.sslBump).toBe(true);
    expect(result.enableDlp).toBe(false);
    expect(result.enableHostAccess).toBe(true);
    expect(result.allowHostPorts).toBe('8080,9090');
    expect(result.allowHostServicePorts).toBe('5432');
    expect(result.difcProxyHost).toBe('proxy.example.com');
    expect(result.difcProxyCaCert).toBe('/path/ca.crt');
  });

  it('maps apiProxy.caCert', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        caCert: '/path/api-proxy-ca.crt',
      },
    });

    expect(result.apiProxyCaCert).toBe('/path/api-proxy-ca.crt');
  });

  it('maps security.legacySecurity boolean', () => {
    const result = mapAwfFileConfigToCliOptions({
      security: { legacySecurity: true },
    });
    expect(result.legacySecurity).toBe(true);
  });

  it('maps deprecated security.securityMode compat to legacySecurity', () => {
    const result = mapAwfFileConfigToCliOptions({
      security: { securityMode: 'compat' },
    });
    expect(result.legacySecurity).toBe(true);
  });

  it('does not set legacySecurity for deprecated security.securityMode strict', () => {
    const result = mapAwfFileConfigToCliOptions({
      security: { securityMode: 'strict' },
    });
    expect(result.legacySecurity).toBeUndefined();
  });

  it('maps container fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      container: {
        memoryLimit: '4g',
        pidsLimit: 2000,
        enableDind: true,
        workDir: '/tmp/awf',
        imageRegistry: 'ghcr.io/custom',
        imageTag: 'v1.0',
        skipPull: true,
        buildLocal: false,
        agentImage: 'custom:latest',
        tty: true,
        dockerHost: 'unix:///var/run/docker.sock',
        dockerHostPathPrefix: '/host',
        runnerToolCachePath: '/opt/hostedtoolcache',
      },
    });

    expect(result.memoryLimit).toBe('4g');
    expect(result.pidsLimit).toBe('2000');
    expect(result.enableDind).toBe(true);
    expect(result.workDir).toBe('/tmp/awf');
    expect(result.imageRegistry).toBe('ghcr.io/custom');
    expect(result.imageTag).toBe('v1.0');
    expect(result.skipPull).toBe(true);
    expect(result.buildLocal).toBe(false);
    expect(result.agentImage).toBe('custom:latest');
    expect(result.tty).toBe(true);
    expect(result.dockerHost).toBe('unix:///var/run/docker.sock');
    expect(result.dockerHostPathPrefix).toBe('/host');
    expect(result.runnerToolCachePath).toBe('/opt/hostedtoolcache');
  });

  it('maps container.mounts to mount array', () => {
    const result = mapAwfFileConfigToCliOptions({
      container: {
        mounts: [
          '/tmp/gh-aw:/tmp/gh-aw:ro',
          '/tmp/gh-aw/home:/tmp/gh-aw/home:rw',
        ],
      },
    });

    expect(result.mount).toEqual([
      '/tmp/gh-aw:/tmp/gh-aw:ro',
      '/tmp/gh-aw/home:/tmp/gh-aw/home:rw',
    ]);
  });

  it('leaves mount undefined when container.mounts is not set', () => {
    const result = mapAwfFileConfigToCliOptions({ container: {} });
    expect(result.mount).toBeUndefined();
  });

  it('maps environment fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      environment: {
        envFile: '.env',
        envAll: true,
        excludeEnv: ['HOME', 'PATH'],
      },
    });

    expect(result.envFile).toBe('.env');
    expect(result.envAll).toBe(true);
    expect(result.excludeEnv).toEqual(['HOME', 'PATH']);
  });

  it('maps logging fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      logging: {
        logLevel: 'debug',
        diagnosticLogs: true,
        auditDir: '/tmp/audit',
        proxyLogsDir: '/tmp/proxy',
        sessionStateDir: '/tmp/state',
      },
    });

    expect(result.logLevel).toBe('debug');
    expect(result.diagnosticLogs).toBe(true);
    expect(result.auditDir).toBe('/tmp/audit');
    expect(result.proxyLogsDir).toBe('/tmp/proxy');
    expect(result.sessionStateDir).toBe('/tmp/state');
  });

  it('maps chroot and dind config-only fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      chroot: {
        binariesSourcePath: '/tmp/gh-aw/runner-bin',
        identity: {
          home: '/tmp/gh-aw/home',
          user: 'runner',
          uid: 1001,
          gid: 1001,
        },
      },
      dind: {
        preStageDirs: true,
        workDir: '/tmp/gh-aw',
        stagingImage: 'ghcr.io/github/gh-aw-firewall/agent:latest',
        stageEngineBinary: {
          path: '/usr/local/bin/copilot',
          targetPath: '/usr/local/bin/copilot',
        },
      },
    });

    expect(result.chrootIdentityHome).toBe('/tmp/gh-aw/home');
    expect(result.chrootIdentityUser).toBe('runner');
    expect(result.chrootIdentityUid).toBe('1001');
    expect(result.chrootIdentityGid).toBe('1001');
    expect(result.chrootBinariesSourcePath).toBe('/tmp/gh-aw/runner-bin');
    expect(result.dindPreStageDirs).toBe(true);
    expect(result.dindWorkDir).toBe('/tmp/gh-aw');
    expect(result.dindStagingImage).toBe('ghcr.io/github/gh-aw-firewall/agent:latest');
    expect(result.dindStageEngineBinaryPath).toBe('/usr/local/bin/copilot');
    expect(result.dindStageEngineBinaryTargetPath).toBe('/usr/local/bin/copilot');
  });

  it('maps apiProxy.auth.anthropicTokenUrl', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        auth: {
          anthropicTokenUrl: 'https://anthropic.internal.example/v1/oauth/token',
        },
      },
    });

    expect(result.anthropicTokenUrl).toBe('https://anthropic.internal.example/v1/oauth/token');
  });

  it('maps apiProxy.auth OIDC provider fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        auth: {
          type: 'github-oidc',
          provider: 'azure',
          oidcAudience: 'api://AzureADTokenExchange',
          azureTenantId: 'tenant-uuid',
          azureClientId: 'client-uuid',
          azureScope: 'https://cognitiveservices.azure.com/.default',
          azureCloud: 'public',
        },
      },
    });

    expect(result.authType).toBe('github-oidc');
    expect(result.authProvider).toBe('azure');
    expect(result.authOidcAudience).toBe('api://AzureADTokenExchange');
    expect(result.authAzureTenantId).toBe('tenant-uuid');
    expect(result.authAzureClientId).toBe('client-uuid');
    expect(result.authAzureScope).toBe('https://cognitiveservices.azure.com/.default');
    expect(result.authAzureCloud).toBe('public');
  });

  it('maps apiProxy.auth AWS and GCP OIDC fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        auth: {
          provider: 'aws',
          awsRoleArn: 'arn:aws:iam::123456789012:role/MyRole',
          awsRegion: 'us-east-1',
          awsRoleSessionName: 'awf-session',
          gcpWorkloadIdentityProvider: 'projects/123/locations/global/workloadIdentityPools/pool/providers/provider',
          gcpServiceAccount: 'sa@project.iam.gserviceaccount.com',
          gcpScope: 'https://www.googleapis.com/auth/cloud-platform',
        },
      },
    });

    expect(result.authProvider).toBe('aws');
    expect(result.authAwsRoleArn).toBe('arn:aws:iam::123456789012:role/MyRole');
    expect(result.authAwsRegion).toBe('us-east-1');
    expect(result.authAwsRoleSessionName).toBe('awf-session');
    expect(result.authGcpWorkloadIdentityProvider).toBe('projects/123/locations/global/workloadIdentityPools/pool/providers/provider');
    expect(result.authGcpServiceAccount).toBe('sa@project.iam.gserviceaccount.com');
    expect(result.authGcpScope).toBe('https://www.googleapis.com/auth/cloud-platform');
  });

  it('maps apiProxy.auth Anthropic OIDC fields', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: {
        auth: {
          provider: 'anthropic',
          anthropicFederationRuleId: 'fdrl_abc123',
          anthropicOrganizationId: 'org-uuid',
          anthropicServiceAccountId: 'svac_abc123',
          anthropicWorkspaceId: 'ws-uuid',
        },
      },
    });

    expect(result.authProvider).toBe('anthropic');
    expect(result.authAnthropicFederationRuleId).toBe('fdrl_abc123');
    expect(result.authAnthropicOrganizationId).toBe('org-uuid');
    expect(result.authAnthropicServiceAccountId).toBe('svac_abc123');
    expect(result.authAnthropicWorkspaceId).toBe('ws-uuid');
  });

  it('maps rateLimiting fields including GitHub API point budgets', () => {
    const result = mapAwfFileConfigToCliOptions({
      rateLimiting: {
        enabled: true, requestsPerHour: 3600, bytesPerMinute: 1048576,
        maxGithubApiPointsRest: 2000, maxGithubApiPointsGraphql: 1500,
      },
    });

    expect(result.rateLimit).toBeUndefined(); // enabled: true → no negated flag
    expect(result.rateLimitRph).toBe('3600');
    expect(result.rateLimitBytesPm).toBe('1048576');
    expect(result.maxGithubApiPointsRest).toBe(2000);
    expect(result.maxGithubApiPointsGraphql).toBe(1500);
  });

  it('maps rateLimiting.maxNumToolCalls to the enclave tool-call cap', () => {
    expect(mapAwfFileConfigToCliOptions({ rateLimiting: { maxNumToolCalls: 25 } }).maxNumToolCalls)
      .toBe(25);
    expect(mapAwfFileConfigToCliOptions({}).maxNumToolCalls).toBeUndefined();
  });

  it('returns undefined for empty allowDomains array', () => {
    const result = mapAwfFileConfigToCliOptions({ network: { allowDomains: [] } });
    expect(result.allowDomains).toBeUndefined();
  });

  it('maps apiProxy.diagnostics.captureBlockedRequests', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: { diagnostics: { captureBlockedRequests: 'redacted' } },
    });
    expect(result.captureBlockedRequests).toBe('redacted');
  });

  it('maps apiProxy.diagnostics.captureBlockedRequests boolean true', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: { diagnostics: { captureBlockedRequests: true } },
    });
    expect(result.captureBlockedRequests).toBe(true);
  });

  it('maps apiProxy.diagnostics.maxCapturedBytes', () => {
    const result = mapAwfFileConfigToCliOptions({
      apiProxy: { diagnostics: { maxCapturedBytes: 500000 } },
    });
    expect(result.maxCapturedBytes).toBe(500000);
  });

  it('leaves captureBlockedRequests and maxCapturedBytes undefined when diagnostics not set', () => {
    const result = mapAwfFileConfigToCliOptions({ apiProxy: {} });
    expect(result.captureBlockedRequests).toBeUndefined();
    expect(result.maxCapturedBytes).toBeUndefined();
  });

  it('maps platform.type to platformType', () => {
    const result = mapAwfFileConfigToCliOptions({ platform: { type: 'ghes' } });
    expect(result.platformType).toBe('ghes');
  });

  it('leaves platformType undefined when platform is not set', () => {
    const result = mapAwfFileConfigToCliOptions({});
    expect(result.platformType).toBeUndefined();
  });

  it('maps runner.topology to runnerTopology', () => {
    const result = mapAwfFileConfigToCliOptions({ runner: { topology: 'arc-dind' } });
    expect(result.runnerTopology).toBe('arc-dind');
  });

  it('maps runner.sysrootImage to sysrootImage', () => {
    const result = mapAwfFileConfigToCliOptions({
      runner: { topology: 'arc-dind', sysrootImage: 'ghcr.io/my-org/sysroot:v1' },
    });
    expect(result.sysrootImage).toBe('ghcr.io/my-org/sysroot:v1');
  });

  it('leaves runnerTopology undefined when runner is not set', () => {
    const result = mapAwfFileConfigToCliOptions({});
    expect(result.runnerTopology).toBeUndefined();
  });

  it('passes unified enclaves through as trusted config-only state', () => {
    const enclaves = [
      { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' as const }] },
    ];
    expect(mapAwfFileConfigToCliOptions({ enclaves }).enclaves).toEqual(enclaves);
  });
});
