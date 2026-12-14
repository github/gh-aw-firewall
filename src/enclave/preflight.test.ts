import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import type { WrapperConfig } from '../types';
import {
  DYNAMIC_ENCLAVE_EXECUTION_UNSUPPORTED_REASON,
  validateEnclavesConfig,
  validateEnclavesStructure,
} from './preflight';
import {
  GH_AW_DYNAMIC_ENCLAVE_POLICY_FIXTURE,
  dynamicEnclavePolicyFixture,
} from './dynamic-policy.test-utils';
import { resolveEnclaveDynamicDelegationHandoff } from './dynamic-delegation-handoff';
import { preflightEnclaveConfig } from './preflight-config';

function config(overrides: Partial<WrapperConfig> = {}): WrapperConfig {
  return {
    workDir: '/tmp/awf',
    enclaves: normalizeEnclavesConfig([
      { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]),
    ...overrides,
  } as WrapperConfig;
}

describe('validateEnclavesConfig', () => {
  const server = {
    image: `ghcr.io/example/content-api@sha256:${'a'.repeat(64)}`,
    port: 3000, healthcheck: '/healthz', runtime: 'docker' as const,
  };

  it('requires the trusted gateway but no repository credential for a standalone server', () => {
    const wrapper = config({
      enclaves: normalizeEnclavesConfig([{ server }]),
      containerRuntime: 'docker',
      topologyAttach: ['awmg-mcpg'],
      networkIsolation: true,
    });
    expect(() => preflightEnclaveConfig(wrapper, { env: {} })).toThrow(/AWF_ENCLAVE_MCP/);
    const result = preflightEnclaveConfig(wrapper, { env: {
      AWF_ENCLAVE_MCP_CAPABILITY: 'a'.repeat(64),
      AWF_ENCLAVE_MCP_GATEWAY_IDENTITY: 'test-run-identity',
      AWF_ENCLAVE_MCP_GATEWAY_CONTAINER: 'awmg-mcpg',
      AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT: 'http://127.0.0.1:8080/mcp/awf-enclave',
      MCP_GATEWAY_API_KEY: 'g'.repeat(48),
    } });
    expect(result.seedStagingRequired).toBe(false);
    expect(validateEnclavesConfig({ ...wrapper, containerRuntime: 'gvisor' }))
      .toEqual([expect.stringContaining('server backend "docker" differs from primary backend "gvisor"')]);
  });

  it('rechecks normalized server constraints and prevents repository mixing', () => {
    const enclaves = normalizeEnclavesConfig([{ server }])!;
    enclaves.server!.image = 'unpinned:latest';
    enclaves.server!.memoryLimit = 'not-a-size';
    enclaves.server!.tmpfsLimit = 'not-a-size';
    enclaves.server!.cpuLimit = '0';
    enclaves.server!.maxResponseBytes = 262145;
    enclaves.server!.readinessTimeout = 301;
    enclaves.server!.writablePaths = ['/etc/shadow'];
    enclaves.server!.healthcheck = 'http://other.test/';
    enclaves.executors.script.enabled = true;
    const errors = validateEnclavesStructure(config({ enclaves })).join('\n');
    expect(errors).toMatch(/mutually exclusive/);
    expect(errors).toMatch(/image/);
    expect(errors).toMatch(/memoryLimit/);
    expect(errors).toMatch(/tmpfsLimit/);
    expect(errors).toMatch(/cpuLimit/);
    expect(errors).toMatch(/healthcheck/);
    expect(errors).toMatch(/readinessTimeout/);
    expect(errors).toMatch(/writablePaths/);
    expect(errors).toMatch(/maxResponseBytes/);
  });

  it('accepts a minimal normalized foundation configuration', () => {
    expect(validateEnclavesConfig(config())).toEqual([]);
  });

  it('preserves error ordering across repository, executor, dynamic, and GitHub validators', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        script: {},
        timeout: 0,
        repos: [{ repo: 'invalid', sensitivity: 'internal' }],
      },
      {
        agent: { model: '', github: { cli: 'invalid' as never } },
        dynamic: dynamicEnclavePolicyFixture({ executor: 'script' }) as never,
      },
    ]);
    const wrapper = config({ enclaves });
    const expected = [
      'enclaves[].repos entry "invalid" is not a bare owner/repo slug',
      'enclaves[].timeout must be between 1 and 4740',
      'enclaves[].agent.model is required when the agent executor is enabled',
      'enclaves[].dynamic.executor must be "agent"',
      DYNAMIC_ENCLAVE_EXECUTION_UNSUPPORTED_REASON,
      'enclaves agent executor requires the AWF API proxy',
      'enclaves[].agent.github.cli must be "issues-read-v1"',
    ];

    expect(validateEnclavesStructure(wrapper)).toEqual(expected);
    expect(validateEnclavesConfig(wrapper)).toEqual(expected);
    expect(validateEnclavesStructure(wrapper, { requireDelegationHandoff: false }))
      .toEqual(expected.filter(error => error !== DYNAMIC_ENCLAVE_EXECUTION_UNSUPPORTED_REASON));
  });

  it('rejects static cloud-hypervisor entries with an omitted Docker-default primary', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        script: {},
        runtime: 'cloud-hypervisor',
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      cloudHypervisor: { previewEnabled: true } as WrapperConfig['cloudHypervisor'],
    })).join('\n')).toMatch(/one sandbox backend/);
  });

  it('rejects cloud-hypervisor image overrides and dynamic agents without fallback', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        script: {},
        runtime: 'cloud-hypervisor',
        image: 'registry.example/script:latest',
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
      {
        agent: { model: 'gpt-5' },
        runtime: 'cloud-hypervisor',
        image: 'registry.example/agent:latest',
        dynamic: dynamicEnclavePolicyFixture() as never,
      },
    ]);

    const errors = validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    }), { requireDelegationHandoff: false }).join('\n');
    expect(errors).toMatch(/image is not supported with runtime "cloud-hypervisor".*never falls back/);
    expect(errors).toMatch(/dynamic is not supported with runtime "cloud-hypervisor".*no runtime fallback/);
  });

  it.each([
    [{ containerRuntime: 'cloud-hypervisor' }, /primary-agent cloud-hypervisor/],
    [{ containerRuntime: 'sbx' }, /primary sbx/],
    [{ containerRuntime: 'nvx' }, /primary nvx/],
    [{ dockerHostPathPrefix: '/runner' }, /path prefix/],
    [{ enableDind: true }, /enableDind/],
    [{ cloudHypervisor: undefined }, /preview.*opt-in/],
  ] as const)('rejects unsupported Cloud Hypervisor host topology %j', (overrides, expected) => {
    const enclaves = normalizeEnclavesConfig([{
      script: {}, runtime: 'cloud-hypervisor',
      repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
    }]);
    const wrapper = config({
      enclaves,
      cloudHypervisor: { previewEnabled: true } as WrapperConfig['cloudHypervisor'],
      ...overrides,
    });
    expect(validateEnclavesConfig(wrapper).join('\n')).toMatch(expected);
  });

  it('rejects mixed microVM/container executor selections before resource effects', () => {
    const enclaves = normalizeEnclavesConfig([
      { script: {}, runtime: 'cloud-hypervisor', repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
      { agent: { model: 'trusted' }, runtime: 'docker', repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      cloudHypervisor: { previewEnabled: true } as WrapperConfig['cloudHypervisor'],
      enableApiProxy: true,
      copilotGithubToken: 'test',
    })).join('\n')).toMatch(/cannot be mixed.*no runtime fallback/);
  });

  it('accepts static GitHub tools structurally pending runtime capability validation', () => {
    const enclaves = normalizeEnclavesConfig([{
      agent: { model: 'trusted', github: { cli: 'issues-read-v1' } },
      runtime: 'cloud-hypervisor', repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
    }]);
    expect(validateEnclavesStructure(config({
      enclaves,
      cloudHypervisor: { previewEnabled: true } as WrapperConfig['cloudHypervisor'],
      enableApiProxy: true,
      copilotGithubToken: 'test',
    }))).toEqual([]);
  });

  it('rejects repositories shared with conflicting sensitivities', () => {
    const enclaves = normalizeEnclavesConfig([
      { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
      { agent: { model: 'gpt-5' }, repos: [{ repo: 'Octo/Private', sensitivity: 'confidential' }] },
    ]);
    expect(validateEnclavesConfig(config({ enclaves })).join('\n'))
      .toMatch(/conflicting sensitivities for "Octo\/Private"/);
  });

  it('rejects a normalized configuration with no executor entry', () => {
    const enclaves = normalizeEnclavesConfig([
      { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]);
    enclaves!.executors.script.enabled = false;
    expect(validateEnclavesConfig(config({ enclaves })).join('\n'))
      .toMatch(/no enclave executor entry is configured/);
  });

  it('rejects an empty repository list', () => {
    const enclaves = normalizeEnclavesConfig([
      { script: {} },
    ]);
    expect(validateEnclavesConfig(config({ enclaves })).join('\n')).toMatch(/entries declare no repos/);
  });

  it('rejects script disclosure bounds the container cannot enforce', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        script: { maxScriptBytes: 65_537 },
        maxOutputBytes: 8_193,
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    const errors = validateEnclavesConfig(config({ enclaves })).join('\n');
    expect(errors).toMatch(/maxScriptBytes must be at most 65536/);
    expect(errors).toMatch(/maxOutputBytes must be at most 8192/);
  });

  it('requires the API proxy and a usable route for the agent executor', () => {
    const enclaves = normalizeEnclavesConfig([
      { agent: { model: 'gpt-5' }, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]);

    expect(validateEnclavesConfig(config({ enclaves })).join('\n')).toMatch(/requires the AWF API proxy/);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
    })).join('\n')).toMatch(/COPILOT_GITHUB_TOKEN/);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    }))).toEqual([]);
  });

  it('rejects malformed executor controls that bypass schema validation', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        script: {
          network: 'bridge' as 'none',
          interpreter: 'ruby' as 'python3',
          maxScriptBytes: 0,
        } as never,
        runtime: 'invalid' as 'docker',
        memoryLimit: 'lots',
        cpuLimit: '0',
        pidsLimit: 0,
        tmpfsLimit: '64',
        maxOutputBytes: 0,
        maxInvocations: 0,
        repos: [{ repo: 'not-a-slug', sensitivity: 'internal' }],
        timeout: 0,
      },
      {
        agent: {
          engine: 'invalid' as 'copilot',
          network: 'bridge' as 'api-proxy-only',
          model: '',
          maxTaskBytes: 0,
        } as never,
        runtime: 'invalid' as 'docker',
        memoryLimit: 'lots',
        cpuLimit: 'all',
        pidsLimit: 0,
        tmpfsLimit: '64',
        maxOutputBytes: 0,
        maxInvocations: 0,
        repos: [{ repo: 'not-a-slug', sensitivity: 'internal' }],
        timeout: 601,
      },
    ]);

    const errors = validateEnclavesConfig(config({ enclaves, enableApiProxy: true })).join('\n');
    expect(errors).toMatch(/not a bare owner\/repo slug/);
    expect(errors).toMatch(/runtime "invalid" is not supported/);
    expect(errors).toMatch(/script.network must be "none"/);
    expect(errors).toMatch(/script.interpreter must be "python3"/);
    expect(errors).toMatch(/timeout must be between/);
    expect(errors).toMatch(/runtime "invalid" is not supported/);
    expect(errors).toMatch(/agent.engine "invalid" is not supported/);
    expect(errors).toMatch(/agent.network must be "api-proxy-only"/);
    expect(errors).toMatch(/agent.model is required/);
    expect(errors).toMatch(/timeout must be between/);
    expect(errors).toMatch(/is not a Docker size/);
    expect(errors).toMatch(/positive Docker --cpus value/);
    expect(errors).toMatch(/must be a positive integer/);
  });

  it('accepts an agent executor with a routed API-proxy model target', () => {
    const enclaves = normalizeEnclavesConfig([
      { agent: { model: 'gpt-test' }, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    }))).toEqual([]);
  });

  it('accepts only the closed GitHub CLI profile when schema validation is bypassed', () => {
    const accepted = normalizeEnclavesConfig([
      {
        agent: { model: 'gpt-test', github: { cli: 'issues-read-v1' } },
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves: accepted,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    }))).toEqual([]);

    const rejected = normalizeEnclavesConfig([
      {
        agent: {
          model: 'gpt-test',
          github: { cli: 'read-only' as 'issues-read-v1' },
        },
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves: rejected,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n')).toMatch(/agent\.github\.cli must be "issues-read-v1"/);
  });

  it('accepts the tools.github shape with a valid allowlist and matching repos', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        agent: {
          model: 'gpt-test',
          tools: {
            github: {
              allowed: ['list_issues', 'issue_read'],
              allowedRepos: ['octo/private'],
              minIntegrity: 'none',
            },
          },
        },
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    }))).toEqual([]);
  });

  it('rejects tools.github when both legacy and new shapes are set', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        agent: {
          model: 'gpt-test',
          github: { cli: 'issues-read-v1' },
          tools: {
            github: {
              allowed: ['list_issues'],
              allowedRepos: ['octo/private'],
            },
          },
        },
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n')).toMatch(/cannot both be set/);
  });

  it('rejects a tools.github allowlist that is empty or outside the closed tool set', () => {
    const emptyAllowed = normalizeEnclavesConfig([
      {
        agent: {
          model: 'gpt-test',
          tools: { github: { allowed: [], allowedRepos: ['octo/private'] } as never },
        },
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves: emptyAllowed,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n')).toMatch(/allowed must be a non-empty, duplicate-free subset/);

    const unknownTool = normalizeEnclavesConfig([
      {
        agent: {
          model: 'gpt-test',
          tools: {
            github: {
              allowed: ['list_issues', 'delete_issue'] as never,
              allowedRepos: ['octo/private'],
            },
          },
        },
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves: unknownTool,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n')).toMatch(/allowed must be a non-empty, duplicate-free subset/);
  });

  it('rejects tools.github.allowedRepos entries not declared in enclaves\\[\\].repos', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        agent: {
          model: 'gpt-test',
          tools: {
            github: {
              allowed: ['list_issues'],
              allowedRepos: ['octo/other'],
            },
          },
        },
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n')).toMatch(/allowedRepos entry "octo\/other" is not declared in the agent entry's own enclaves\[\]\.repos/);
  });

  it('rejects an allowedRepos entry declared only for the script executor, not the agent entry', () => {
    const enclaves = normalizeEnclavesConfig([
      { script: {}, repos: [{ repo: 'octo/script-only', sensitivity: 'internal' }] },
      {
        agent: {
          model: 'gpt-test',
          tools: {
            github: {
              allowed: ['list_issues'],
              allowedRepos: ['octo/script-only'],
            },
          },
        },
        repos: [{ repo: 'octo/agent-only', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n'))
      .toMatch(/allowedRepos entry "octo\/script-only" is not declared in the agent entry's own enclaves\[\]\.repos/);
  });

  it('rejects an invalid tools.github.minIntegrity value', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        agent: {
          model: 'gpt-test',
          tools: {
            github: {
              allowed: ['list_issues'],
              allowedRepos: ['octo/private'],
              minIntegrity: 'bogus' as never,
            },
          },
        },
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n')).toMatch(/minIntegrity must be one of/);
  });

  it('rejects an agent executor whose engine has no audited enclave image', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        agent: { model: 'gemini-test', engine: 'gemini' },
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    const errors = validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      anthropicApiKey: 'key',
    })).join('\n');
    expect(errors).toMatch(/engine "gemini" is not implemented/);
    expect(errors).toMatch(/never fall back to a different engine/);
  });

  it.each(['docker', 'cloud-hypervisor'] as const)('accepts native Codex and Claude engines on %s', runtime => {
    for (const engine of ['codex', 'claude'] as const) {
      const enclaves = normalizeEnclavesConfig([{
        agent: { engine, profile: engine === 'claude' ? 'anthropic' : 'openai', model: 'trusted' },
        runtime, repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      }]);
      expect(validateEnclavesStructure(config({
        enclaves, enableApiProxy: true, anthropicApiKey: 'key', openaiApiKey: 'key',
        ...(runtime === 'cloud-hypervisor' ? { cloudHypervisor: {
          previewEnabled: true, mountPolicy: 'workspace-only' as const,
          cloudHypervisorBinary: '/usr/local/bin/cloud-hypervisor',
          vcpuCount: 1, memoryMib: 768, apiTimeoutMs: 5000,
        } } : {}),
      }))).toEqual([]);
    }
  });

  it('rejects Claude token limits until Messages accounting is supported', () => {
    const enclaves = normalizeEnclavesConfig([{
      agent: { engine: 'claude', profile: 'anthropic', model: 'trusted', maxModelTokens: 128 },
      repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
    }]);
    expect(validateEnclavesConfig(config({
      enclaves, enableApiProxy: true, anthropicApiKey: 'key',
    })).join('\n')).toMatch(/maxModelTokens is not supported with the Claude engine/);
  });

  it.each([
    ['codex', 'anthropic'], ['claude', 'openai'],
  ] as const)('rejects mismatched %s provider profile %s', (engine, profile) => {
    const enclaves = normalizeEnclavesConfig([{
      agent: { engine, profile, model: 'trusted' },
      repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
    }]);
    expect(validateEnclavesConfig(config({
      enclaves, enableApiProxy: true, anthropicApiKey: 'key', openaiApiKey: 'key',
    })).join('\n')).toMatch(/profile does not match/);
  });

  it('rejects an agent executor without a configured provider route', () => {
    const enclaves = normalizeEnclavesConfig([
      { agent: { model: 'gpt-test' }, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]);
    expect(validateEnclavesConfig(config({ enclaves, enableApiProxy: true })).join('\n'))
      .toMatch(/requires a configured API target for engine "copilot"/);
  });

  it('rejects a Copilot base URL without a credential', () => {
    const enclaves = normalizeEnclavesConfig([
      { agent: { model: 'gpt-test' }, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotProviderBaseUrl: 'https://models.example.test',
    })).join('\n')).toMatch(/requires a configured API target for engine "copilot"/);
  });

  it('rejects any enclave executor combined with a Docker socket in the primary agent', () => {
    expect(validateEnclavesConfig(config({ enableDind: true })).join('\n'))
      .toMatch(/enclaves cannot be combined with enableDind/);

    const enclaves = normalizeEnclavesConfig([
      { agent: { model: 'gpt-test' }, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]);
    expect(validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
      enableDind: true,
    })).join('\n')).toMatch(/enclaves cannot be combined with enableDind/);
  });

  it('rejects script-only enclaves when the primary agent receives the Docker socket', () => {
    expect(validateEnclavesConfig(config({ enableDind: true }))).toEqual(
      expect.arrayContaining([expect.stringContaining('cannot be combined with enableDind')]),
    );
  });

  it.each([
    '/var/run/docker.sock:/var/run/docker.sock',
    '/var/run/docker.sock:/run/docker.sock',
  ])('accepts a custom socket bind covered by the Docker socket mask: %s', (volume) => {
    expect(validateEnclavesConfig(config({ volumeMounts: [volume] }))).toEqual([]);
  });

  it.each([
    '/var/run/docker.sock:/data/docker.sock',
    '/run/docker.sock:/data/docker.sock',
    '/var/run:/host-run:ro',
  ])('rejects a custom bind that exposes the Docker socket: %s', (volume) => {
    expect(validateEnclavesConfig(config({ volumeMounts: [volume] })).join('\n'))
      .toMatch(/cannot expose the Docker socket.*custom volume/);
  });

  it('rejects an agent executor that cannot reach a model or drops its network', () => {
    const enclaves = normalizeEnclavesConfig([
      { agent: { model: '' }, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]);
    const errors = validateEnclavesConfig(config({ enclaves })).join('\n');
    expect(errors).toMatch(/agent.model is required/);
    expect(errors).toMatch(/agent executor requires the AWF API proxy/);
  });

  it('rejects agent disclosure and resource bounds the enclave cannot enforce', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        agent: { model: 'gpt-test' },
        memoryLimit: 'huge',
        cpuLimit: '0',
        pidsLimit: 0,
        maxOutputBytes: 0,
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
        timeout: 100_000,
      },
    ]);
    const errors = validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n');
    for (const pattern of [
      /timeout must be between/,
      /memoryLimit is not a Docker size/,
      /cpuLimit must be a positive/,
      /pidsLimit must be a positive integer/,
      /maxOutputBytes must be a positive integer/,
    ]) {
      expect(errors).toMatch(pattern);
    }
  });

  it('rejects agent bounds above the server and native-loop hard ceilings', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        agent: { model: 'gpt-test', maxTaskBytes: 65_537 },
        maxOutputBytes: 8193,
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    const errors = validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n');
    expect(errors).toMatch(/maxOutputBytes must be at most 8192/);
    expect(errors).toMatch(/agent.maxTaskBytes must be at most 65536/);
  });
});

describe('validateEnclavesConfig dynamic policy', () => {
  function dynamicConfig(overrides: Record<string, unknown> = {}): WrapperConfig {
    const enclaves = normalizeEnclavesConfig([
      { agent: { model: 'gpt-5' }, dynamic: dynamicEnclavePolicyFixture(overrides) as never },
    ]);
    return config({ enclaves, enableApiProxy: true, copilotGithubToken: 'token' });
  }

  /** Structural errors only: every dynamic entry also carries the boundary refusal. */
  function structuralErrors(overrides: Record<string, unknown> = {}): string {
    return validateEnclavesConfig(dynamicConfig(overrides))
      .filter((error) => error !== DYNAMIC_ENCLAVE_EXECUTION_UNSUPPORTED_REASON)
      .join('\n');
  }

  it('accepts the exact gh-aw compiler envelope without any structural error', () => {
    expect(structuralErrors()).toBe('');
  });

  it('refuses to execute a dynamic entry, naming the missing delegation handoff', () => {
    const errors = validateEnclavesConfig(dynamicConfig());
    expect(errors).toContain(DYNAMIC_ENCLAVE_EXECUTION_UNSUPPORTED_REASON);
    expect(DYNAMIC_ENCLAVE_EXECUTION_UNSUPPORTED_REASON)
      .toMatch(/github-repository-delegation-v1/);
    expect(DYNAMIC_ENCLAVE_EXECUTION_UNSUPPORTED_REASON)
      .toMatch(/never falls back to a static seed catalog/);
  });

  it('refuses a dynamic entry when the handoff is present but malformed', () => {
    const errors = validateEnclavesConfig(
      dynamicConfig(),
      {
        delegationHandoff: resolveEnclaveDynamicDelegationHandoff({
          endpoint:
            'http://localhost:8090/internal/awf-enclave-mcp-control/github-repository-delegation-v1',
          capability: 'a'.repeat(64),
        }),
      },
    );
    expect(errors.join('\n')).toMatch(/must be the loopback-only mcpg control endpoint/);
    expect(errors).not.toContain(DYNAMIC_ENCLAVE_EXECUTION_UNSUPPORTED_REASON);
  });

  it('accepts a dynamic entry once the compiler handoff is valid', () => {
    const errors = validateEnclavesConfig(
      dynamicConfig(),
      {
        delegationHandoff: resolveEnclaveDynamicDelegationHandoff({
          endpoint:
            'http://127.0.0.1:8090/internal/awf-enclave-mcp-control/github-repository-delegation-v1',
          capability: 'a'.repeat(64),
        }),
      },
    );
    expect(errors).toEqual([]);
  });

  it('rejects an unsupported sensitivity', () => {
    expect(structuralErrors({ sensitivity: 'bogus' }))
      .toMatch(/dynamic.sensitivity "bogus" is not supported/);
  });

  it('rejects a non-agent executor', () => {
    expect(structuralErrors({ executor: 'script' })).toMatch(/dynamic.executor must be "agent"/);
  });

  it('rejects an envelope with no allowed owners or repositories', () => {
    expect(structuralErrors({ allowedOwners: [], allowedRepositories: [] }))
      .toMatch(/must declare at least one allowed owner or repository/);
  });

  it('rejects noncanonical owner and repository selectors', () => {
    expect(structuralErrors({ allowedOwners: ['Octo-Org'] }))
      .toMatch(/allowedOwners entry "Octo-Org" is not a canonical lowercase owner/);
    expect(structuralErrors({ allowedOwners: [], allowedRepositories: ['Octo-Org/Repo'] }))
      .toMatch(/allowedRepositories entry "Octo-Org\/Repo" is not a canonical/);
  });

  it('rejects an unsupported GitHub policy version', () => {
    expect(structuralErrors({
      githubPolicy: { version: 'github-repository-read-v2', tools: ['list_issues', 'issue_read'] },
    })).toMatch(/githubPolicy.version "github-repository-read-v2" is not supported/);
  });

  it('rejects a GitHub tool set narrower or wider than the closed pair', () => {
    expect(structuralErrors({
      githubPolicy: { version: 'github-repository-read-v1', tools: ['list_issues'] },
    })).toMatch(/githubPolicy.tools must be exactly/);
  });

  it('rejects maxRepositories above the compiler-aligned bound', () => {
    expect(structuralErrors({ maxRepositories: 1001 }))
      .toMatch(/maxRepositories must be at most 1000/);
    expect(structuralErrors({ maxRepositories: 1000 })).toBe('');
  });

  it('requires every compiler-owned limit', () => {
    const errors = structuralErrors({
      limits: {
        timeoutSeconds: 120,
        memoryLimit: '1g',
        cpuLimit: '1',
        pidsLimit: 128,
        tmpfsLimit: '256m',
        maxOutputBytes: 8192,
        maxTaskBytes: 4096,
      },
    });
    expect(errors).toMatch(/limits.maxModelRequests must be a positive integer/);
    expect(errors).toMatch(/limits.maxModelTokens must be a positive integer/);
  });

  it('rejects malformed limits and out-of-range model bounds', () => {
    const errors = structuralErrors({
      limits: {
        timeoutSeconds: 120,
        memoryLimit: 'bogus',
        cpuLimit: '1',
        pidsLimit: 1,
        tmpfsLimit: '1m',
        maxOutputBytes: 1,
        maxTaskBytes: 1,
        maxModelRequests: 65,
        maxModelTokens: 32769,
      },
    });
    expect(errors).toMatch(/limits.memoryLimit is not a Docker size/);
    expect(errors).toMatch(/limits.maxModelRequests must be at most 64/);
    expect(errors).toMatch(/limits.maxModelTokens must be at most 32768/);
  });

  it('rejects a timeoutSeconds outside the enclave bound', () => {
    expect(structuralErrors({
      limits: { ...GH_AW_DYNAMIC_ENCLAVE_POLICY_FIXTURE.limits, timeoutSeconds: 4741 },
    })).toMatch(/limits.timeoutSeconds must be between 1 and 4740/);
  });

  it('rejects malformed or out-of-range quotas', () => {
    expect(structuralErrors({
      quotas: { maxInvocations: 0, maxOutputBytes: 1, maxExecutionSeconds: 1 },
    })).toMatch(/quotas.maxInvocations must be a positive integer/);
    expect(structuralErrors({
      quotas: { maxInvocations: 10001, maxOutputBytes: 1048577, maxExecutionSeconds: 86401 },
    })).toMatch(/quotas.maxInvocations must be at most 10000/);
    expect(structuralErrors({
      quotas: { maxInvocations: 1, maxOutputBytes: 1048577, maxExecutionSeconds: 1 },
    })).toMatch(/quotas.maxOutputBytes must be at most 1048576/);
    expect(structuralErrors({
      quotas: { maxInvocations: 1, maxOutputBytes: 1, maxExecutionSeconds: 86401 },
    })).toMatch(/quotas.maxExecutionSeconds must be at most 86400/);
  });

  it('rejects audit labels that are not a non-empty unique canonical array', () => {
    expect(structuralErrors({ auditLabels: [] }))
      .toMatch(/auditLabels must be a non-empty array/);
    expect(structuralErrors({ auditLabels: { run: 'test-run' } }))
      .toMatch(/auditLabels must be a non-empty array/);
    expect(structuralErrors({ auditLabels: ['dup', 'dup'] }))
      .toMatch(/auditLabels must not contain duplicate labels/);
    expect(structuralErrors({ auditLabels: ['not a label'] }))
      .toMatch(/auditLabels entry "not a label" must match/);
    expect(structuralErrors({ auditLabels: ['-leading-dash'] }))
      .toMatch(/auditLabels entry "-leading-dash" must match/);
  });

  it('rejects an already-expired envelope', () => {
    expect(structuralErrors({ expiresAt: '2000-01-01T00:00:00Z' }))
      .toMatch(/expiresAt must be in the future/);
  });

  it('requires either repos or a dynamic policy for an enabled agent entry', () => {
    const enclaves = normalizeEnclavesConfig([{ agent: { model: 'gpt-5' } }]);
    const errors = validateEnclavesConfig(config({
      enclaves,
      enableApiProxy: true,
      copilotGithubToken: 'token',
    })).join('\n');
    expect(errors).toMatch(/requires either a non-empty "repos" list or a "dynamic" policy/);
  });
});
