import { validateAwfFileConfig } from '../config-file';
import {
  ENCLAVE_AGENT_EXECUTOR_DEFAULTS,
  ENCLAVE_SCRIPT_EXECUTOR_DEFAULTS,
  ENCLAVES_DEFAULTS,
} from '../types/enclave-options';
import { normalizeEnclavesConfig } from './enclave-parser';
import {
  GH_AW_DYNAMIC_ENCLAVE_POLICY_FIXTURE,
  dynamicEnclavePolicyFixture,
  typedDynamicEnclavePolicyFixture,
} from '../enclave/dynamic-policy.test-utils';

/** The exact envelope the gh-aw compiler emits (see the fixture's provenance). */
const dynamicPolicy = typedDynamicEnclavePolicyFixture;

const repository = { repo: 'octo-org/private-service', sensitivity: 'confidential' as const };

describe('normalizeEnclavesConfig', () => {
  const server = {
    image: `ghcr.io/example/content-api@sha256:${'a'.repeat(64)}`,
    port: 3000,
    healthcheck: '/healthz',
  };

  it('normalizes default Cloud Hypervisor server controls without staging repos', () => {
    const config = normalizeEnclavesConfig([{
      server: {
        ...server,
        readiness_timeout: 90,
        writable_paths: ['/app/data', '/var/cache/app'],
        receipts: true,
        limits: {
          memory_limit: '1g', cpu_limit: '0.5', pids_limit: 64, tmpfs_limit: '256m', max_requests: 42,
          max_request_bytes: 1024, max_response_bytes: 8192, requests_per_second: 5,
          request_timeout_ms: 3000,
        },
      },
      timeout: 200,
    }], { primaryRuntime: 'cloud-hypervisor' });
    expect(config).toMatchObject({
      enabled: true,
      privateRepos: [],
      executors: { script: { enabled: false }, agent: { enabled: false } },
      server: {
        ...server, enabled: true, runtime: 'cloud-hypervisor', timeout: 200, receipts: true,
        readinessTimeout: 90, writablePaths: ['/app/data', '/var/cache/app'],
        memoryLimit: '1g', cpuLimit: '0.5', pidsLimit: 64, tmpfsLimit: '256m', maxRequests: 42,
        maxRequestBytes: 1024, maxResponseBytes: 8192, requestsPerSecond: 5, requestTimeoutMs: 3000,
      },
    });
  });

  it('requires the primary to match the default or explicit server backend', () => {
    expect(() => normalizeEnclavesConfig([{ server }], {})).toThrow(/server backend.*primary backend "docker"/);
    const docker = { server: { ...server, runtime: 'docker' as const } };
    expect(normalizeEnclavesConfig([docker], {})?.server?.runtime).toBe('docker');
    expect(() => normalizeEnclavesConfig([docker], { primaryRuntime: 'cloud-hypervisor' }))
      .toThrow(/server backend.*primary backend "cloud-hypervisor"/);
  });

  it.each([
    [{ server }, { script: {}, repos: [repository] }],
    [{ server }, { server }],
    [{ server, repos: [repository] }],
    [{ server, script: {} }],
    [{ server, runtime: 'docker' }],
    [{ server: { ...server, image: 'ghcr.io/example/content-api:latest' } }],
    [{ server: { ...server, runtime: 'gvisor' } }],
    [{ server: { ...server, port: 65536 } }],
    [{ server: { ...server, healthcheck: '//other.test/healthz' } }],
    [{ server: { ...server, healthcheck: '/test\r\n' } }],
    [{ server: { ...server, readiness_timeout: 0 } }],
    [{ server: { ...server, readiness_timeout: 301 } }],
    [{ server: { ...server, writable_paths: ['/etc/passwd'] } }],
    [{ server: { ...server, writable_paths: ['/tmp'] } }],
    [{ server: { ...server, writable_paths: ['/busybox'] } }],
    [{ server: { ...server, writable_paths: ['/app/../data'] } }],
    [{ server: { ...server, writable_paths: ['/app/data:rw'] } }],
    [{ server: { ...server, writable_paths: ['/app/data', '/app/data'] } }],
    [{ server: { ...server, limits: { tmpfs_limit: 'not-a-size' } } }],
    [{ server: { ...server, limits: { max_request_bytes: 131073 } } }],
    [{ server: { ...server, limits: { max_response_bytes: 262145 } } }],
    [{ server: { ...server, limits: { request_timeout_ms: 60001 } } }],
    [{ server: { ...server, limits: { max_requests: 0 } } }],
    [{ server: { ...server, limits: { unknown_limit: 3 } } }],
  ].map(enclaves => ({ enclaves })))('rejects invalid server configuration %#', ({ enclaves }) => {
    expect(validateAwfFileConfig({ enclaves }).length).toBeGreaterThan(0);
    expect(() => normalizeEnclavesConfig(enclaves as never)).toThrow(/enclaves/);
  });

  it.each(['gvisor', 'sbx', 'cloud-hypervisor'] as const)(
    'inherits the selected %s backend for both executor kinds', primaryRuntime => {
      const config = normalizeEnclavesConfig([
        { script: {}, repos: [repository] },
        { agent: { model: 'gpt-5' }, repos: [repository] },
      ], { primaryRuntime });
      expect(config?.executors.script.runtime).toBe(primaryRuntime);
      expect(config?.executors.agent.runtime).toBe(primaryRuntime);
    },
  );

  it('normalizes the default and aliased primary backends', () => {
    for (const primaryRuntime of [undefined, 'docker', 'runc']) {
      expect(normalizeEnclavesConfig([
        { script: {}, repos: [repository] },
      ], { primaryRuntime })?.executors.script.runtime).toBe('docker');
    }
    expect(normalizeEnclavesConfig([
      { script: {}, repos: [repository] },
    ], { primaryRuntime: 'runsc' })?.executors.script.runtime).toBe('gvisor');
  });

  it('rejects explicit mismatches instead of rewriting them', () => {
    expect(() => normalizeEnclavesConfig([
      { script: {}, runtime: 'docker', repos: [repository] },
    ], { primaryRuntime: 'cloud-hypervisor' })).toThrow(/one sandbox backend/);
    expect(() => normalizeEnclavesConfig([
      { script: {}, runtime: 'cloud-hypervisor', repos: [repository] },
    ], {})).toThrow(/primary backend "docker"/);
  });

  it('accepts an explicit matching runtime and ignores unselected executor defaults', () => {
    const config = normalizeEnclavesConfig([
      { script: {}, runtime: 'cloud-hypervisor', repos: [repository] },
    ], { primaryRuntime: 'cloud-hypervisor' });
    expect(config?.executors.script.runtime).toBe('cloud-hypervisor');
    expect(config?.executors.agent.enabled).toBe(false);
  });

  it('preserves an explicitly selected VM agent under a matching primary', () => {
    const config = normalizeEnclavesConfig([{
      agent: { model: 'gpt-5', tools: { github: {
        allowed: ['issue_read'], allowedRepos: [repository.repo],
      } } },
      runtime: 'cloud-hypervisor', repos: [repository],
    }], { primaryRuntime: 'cloud-hypervisor' });
    expect(config?.executors.agent.runtime).toBe('cloud-hypervisor');
    expect(config?.executors.agent.tools?.github?.allowed).toEqual(['issue_read']);
    expect(config?.executors.script.enabled).toBe(false);
  });

  it('keeps unsupported NVX enclave execution closed without affecting standalone NVX', () => {
    expect(() => normalizeEnclavesConfig([
      { script: {}, repos: [repository] },
    ], { primaryRuntime: 'nvx' })).toThrow(/NVX enclaves are not implemented/);
    expect(normalizeEnclavesConfig(undefined, { primaryRuntime: 'nvx' })).toBeUndefined();
    expect(normalizeEnclavesConfig([], { primaryRuntime: 'nvx' })?.enabled).toBe(false);
  });

  it('is absent unless the section is configured', () => {
    expect(normalizeEnclavesConfig(undefined)).toBeUndefined();
  });

  it('applies conservative defaults without enabling executors', () => {
    expect(normalizeEnclavesConfig([])).toEqual(ENCLAVES_DEFAULTS);
    expect(ENCLAVES_DEFAULTS).toEqual({
      enabled: false,
      privateRepos: [],
      executors: {
        script: ENCLAVE_SCRIPT_EXECUTOR_DEFAULTS,
        agent: ENCLAVE_AGENT_EXECUTOR_DEFAULTS,
      },
    });
  });

  it('normalizes the keyed-array contract into trusted executor config', () => {
    expect(normalizeEnclavesConfig([
      { script: {}, repos: [repository], timeout: 45 },
      { agent: { model: 'gpt-5' }, repos: [repository], timeout: 180 },
    ])).toMatchObject({
      enabled: true,
      privateRepos: [repository],
      executors: {
        script: { enabled: true, network: 'none', interpreter: 'python3', timeout: 45 },
        agent: { enabled: true, network: 'api-proxy-only', model: 'gpt-5', timeout: 180 },
      },
    });
  });

  it('defaults script and agent timeouts to 30 and 120 seconds', () => {
    const config = normalizeEnclavesConfig([
      { script: {}, repos: [repository] },
      { agent: { model: 'gpt-5' }, repos: [repository] },
    ]);
    expect(config?.executors.script.timeout).toBe(30);
    expect(config?.executors.agent.timeout).toBe(120);
  });

  it('provides memory headroom beyond the bounded agent tmpfs mounts', () => {
    const config = normalizeEnclavesConfig([
      { agent: { model: 'gpt-5' }, repos: [repository] },
    ]);
    expect(config?.executors.agent.memoryLimit).toBe('1g');
    expect(config?.executors.agent.tmpfsLimit).toBe('256m');
    expect(config?.executors.script.memoryLimit).toBe('512m');
    expect(config?.executors.script.tmpfsLimit).toBe('64m');
  });

  it('preserves trusted executor overrides', () => {
    expect(normalizeEnclavesConfig([
      { script: {}, runtime: 'gvisor', image: 'registry/script@sha256:abc', repos: [repository] },
    ])).toMatchObject({
      executors: {
        script: { enabled: true, runtime: 'gvisor', image: 'registry/script@sha256:abc' },
        agent: { enabled: false },
      },
    });
  });

  it('preserves cloud-hypervisor independently for script and agent entries', () => {
    const config = normalizeEnclavesConfig([
      { script: {}, runtime: 'cloud-hypervisor', repos: [repository] },
      { agent: { model: 'gpt-5' }, runtime: 'cloud-hypervisor', repos: [repository] },
    ]);

    expect(config?.executors.script.runtime).toBe('cloud-hypervisor');
    expect(config?.executors.agent.runtime).toBe('cloud-hypervisor');
  });

  it('preserves the closed enclave GitHub CLI profile', () => {
    expect(normalizeEnclavesConfig([
      {
        agent: {
          model: 'gpt-5',
          github: { cli: 'issues-read-v1' },
        },
        repos: [repository],
      },
    ])?.executors.agent.github).toEqual({ cli: 'issues-read-v1' });
  });

  it('preserves the tools.github shape', () => {
    expect(normalizeEnclavesConfig([
      {
        agent: {
          model: 'gpt-5',
          tools: {
            github: {
              allowed: ['list_issues', 'issue_read'],
              allowedRepos: ['octo-org/repo-b'],
              minIntegrity: 'none',
            },
          },
        },
        repos: [repository],
      },
    ])?.executors.agent.tools).toEqual({
      github: {
        allowed: ['list_issues', 'issue_read'],
        allowedRepos: ['octo-org/repo-b'],
        minIntegrity: 'none',
      },
    });
  });

  it('keeps a repository shared by both entries as one budgeted catalog entry', () => {
    expect(normalizeEnclavesConfig([
      { script: {}, repos: [repository] },
      { agent: { model: 'gpt-5' }, repos: [repository] },
    ])?.privateRepos).toEqual([repository]);
  });

  it('keeps conflicting sensitivities so validation can reject them', () => {
    expect(normalizeEnclavesConfig([
      { script: {}, repos: [repository] },
      { agent: { model: 'gpt-5' }, repos: [{ repo: 'octo-org/private-service', sensitivity: 'internal' }] },
    ])?.privateRepos).toHaveLength(2);
  });

  it('rejects entries that do not declare exactly one executor key', () => {
    expect(() => normalizeEnclavesConfig([{ repos: [repository] } as never])).toThrow(/exactly one/);
    expect(() => normalizeEnclavesConfig([
      { script: {}, agent: { model: 'gpt-5' }, repos: [repository] } as never,
    ])).toThrow(/exactly one/);
  });

  it('rejects more than one entry per executor kind', () => {
    expect(() => normalizeEnclavesConfig([
      { script: {}, repos: [repository] },
      { script: {}, repos: [repository] },
    ])).toThrow(/at most one "script" entry/);
    expect(() => normalizeEnclavesConfig([
      { agent: { model: 'gpt-5' }, repos: [repository] },
      { agent: { model: 'gpt-5' }, repos: [repository] },
    ])).toThrow(/at most one "agent" entry/);
  });

  it('rejects a "dynamic" policy declared on a "script" entry', () => {
    expect(() => normalizeEnclavesConfig([
      { script: {}, dynamic: dynamicPolicy() } as never,
    ])).toThrow(/agent-only/);
  });

  it('rejects "dynamic" and "repos" declared together on the same entry', () => {
    expect(() => normalizeEnclavesConfig([
      { agent: { model: 'gpt-5' }, repos: [repository], dynamic: dynamicPolicy() },
    ])).toThrow(/mutually exclusive/);
  });

  it('normalizes an agent entry with a dynamic policy and no static repos', () => {
    const config = normalizeEnclavesConfig([
      { agent: { model: 'gpt-5' }, dynamic: dynamicPolicy() },
    ]);
    expect(config?.privateRepos).toEqual([]);
    expect(config?.executors.agent.repos).toEqual([]);
    expect(config?.executors.agent.dynamic).toEqual(dynamicPolicy());
  });

  it('normalizes a Cloud Hypervisor server entry with a paired browser enclave and defaults', () => {
    const image = `ghcr.io/example/app@sha256:${'a'.repeat(64)}`;
    const browserImage = `ghcr.io/example/browser@sha256:${'b'.repeat(64)}`;
    const config = normalizeEnclavesConfig([{
      server: {
        runtime: 'cloud-hypervisor',
        image,
        port: 8080,
        healthcheck: '/health',
        browser: {
          image: browserImage,
          limits: { max_static_asset_requests: 1024 },
          redact_headers: ['authorization', 'x-custom'],
        },
      },
    }]);

    expect(config?.server?.browser).toEqual({
      enabled: true,
      image: browserImage,
      runtime: 'cloud-hypervisor',
      readinessTimeout: 60,
      memoryLimit: '2g',
      cpuLimit: '2',
      pidsLimit: 512,
      tmpfsLimit: '256m',
      shmLimit: '256m',
      writablePaths: [],
      receipts: true,
      redactHeaders: ['authorization', 'x-custom'],
      maxRequests: 512,
      maxStaticAssetRequests: 1024,
      maxRequestBytes: 131_072,
      maxResponseBytes: 4_194_304,
      requestsPerSecond: 50,
      requestTimeoutMs: 15_000,
    });
  });

  it('defaults an omitted browser image only through the production resolver', () => {
    const image = `ghcr.io/example/app@sha256:${'a'.repeat(64)}`;
    const browserImage = `ghcr.io/example/browser@sha256:${'b'.repeat(64)}`;
    const entry = () => [{
      server: { runtime: 'cloud-hypervisor' as const, image, port: 8080, healthcheck: '/health', browser: {} },
    }];
    const defaultBrowserImage = jest.fn(() => browserImage);
    const selection = { primaryRuntime: 'cloud-hypervisor', defaultBrowserImage };

    expect(normalizeEnclavesConfig(entry(), selection)?.server?.browser?.image).toBe(browserImage);
    expect(() => normalizeEnclavesConfig(entry())).toThrow('enclaves[].server.browser.image is required');

    defaultBrowserImage.mockClear();
    const explicit = [{ server: { ...entry()[0].server, browser: { image: browserImage } } }];
    normalizeEnclavesConfig(explicit, selection);
    expect(defaultBrowserImage).not.toHaveBeenCalled();
  });

  it('rejects server.browser when the server runtime is not cloud-hypervisor', () => {
    const image = `ghcr.io/example/app@sha256:${'a'.repeat(64)}`;
    const browserImage = `ghcr.io/example/browser@sha256:${'b'.repeat(64)}`;
    expect(() => normalizeEnclavesConfig([{
      server: {
        runtime: 'docker',
        image,
        port: 8080,
        healthcheck: '/health',
        browser: { image: browserImage },
      },
    }])).toThrow(/requires the cloud-hypervisor backend/);
  });
});

describe('enclaves JSON Schema', () => {
  it('accepts the gh-aw keyed-array contract', () => {
    expect(validateAwfFileConfig({
      enclaves: [
        { script: {}, repos: [repository], timeout: 45 },
        { agent: { model: 'gpt-5' }, repos: [repository], timeout: 180 },
      ],
    })).toEqual([]);
    expect(validateAwfFileConfig({ enclaves: [{ script: {}, repos: [repository] }] })).toEqual([]);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5', github: { cli: 'issues-read-v1' } },
        repos: [repository],
      }],
    })).toEqual([]);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: {
          model: 'gpt-5',
          tools: {
            github: {
              allowed: ['list_issues', 'issue_read'],
              allowedRepos: ['octo-org/repo-b'],
              minIntegrity: 'none',
            },
          },
        },
        repos: [repository],
      }],
    })).toEqual([]);
    expect(validateAwfFileConfig({
      enclaves: [{
        script: {},
        runtime: 'cloud-hypervisor',
        repos: [repository],
      }],
    })).toEqual([]);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        runtime: 'cloud-hypervisor',
        repos: [repository],
      }],
    })).toEqual([]);
  });

  it('requires repos and exactly one executor key per entry', () => {
    expect(validateAwfFileConfig({ enclaves: [{ script: {} }] }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({ enclaves: [{ repos: [repository] }] }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{ script: {}, agent: { model: 'gpt-5' }, repos: [repository] }],
    }).length).toBeGreaterThan(0);
  });

  it('allows at most one entry per executor kind', () => {
    expect(validateAwfFileConfig({
      enclaves: [
        { script: {}, repos: [repository] },
        { script: {}, repos: [repository] },
      ],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [
        { agent: { model: 'gpt-5' }, repos: [repository] },
        { agent: { model: 'gpt-4' }, repos: [repository] },
      ],
    }).length).toBeGreaterThan(0);
  });

  it('requires agent.model and rejects legacy shapes', () => {
    expect(validateAwfFileConfig({ enclaves: [{ agent: {}, repos: [repository] }] }).length)
      .toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: { enabled: true, privateRepos: [repository], executors: { script: { enabled: true } } },
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{ script: {}, repositories: [repository] }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{ script: { enabled: true }, repos: [repository] }],
    }).length).toBeGreaterThan(0);
  });

  it('keeps trusted controls closed and bounded', () => {
    expect(validateAwfFileConfig({
      enclaves: [{ script: { maxScriptBytes: 65_537 }, repos: [repository] }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{ agent: { model: 'gpt-5', tools: ['shell'] }, repos: [repository] }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{ script: { github: { cli: 'issues-read-v1' } }, repos: [repository] }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{ agent: { model: 'gpt-5', github: { cli: 'read-only' } }, repos: [repository] }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: {
          model: 'gpt-5',
          github: { cli: 'issues-read-v1', endpoint: 'https://example.test' },
        },
        repos: [repository],
      }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5', tools: { github: { allowed: ['delete_issue'], allowedRepos: ['o/r'] } } },
        repos: [repository],
      }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5', tools: { github: { allowed: ['list_issues'] } } },
        repos: [repository],
      }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: {
          model: 'gpt-5',
          tools: { github: { allowed: ['list_issues'], allowedRepos: ['o/r'], minIntegrity: 'bogus' } },
        },
        repos: [repository],
      }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5', maxModelRequests: 3, maxModelTokens: 10_000 },
        runtime: 'gvisor',
        image: 'registry/agent@sha256:abc',
        memoryLimit: '256m',
        cpuLimit: '0.5',
        pidsLimit: 32,
        tmpfsLimit: '24m',
        maxOutputBytes: 2048,
        maxInvocations: 3,
        repos: [repository],
      }],
    })).toEqual([]);
    expect(validateAwfFileConfig({
      enclaves: [{ agent: { model: 'gpt-5' }, repos: [repository], timeout: 4740 }],
    })).toEqual([]);
    expect(validateAwfFileConfig({
      enclaves: [{ script: {}, repos: [repository], timeout: 4741 }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{ agent: { model: 'gpt-5' }, repos: [repository], timeout: 4741 }],
    }).length).toBeGreaterThan(0);
  });

  it('accepts the exact gh-aw compiler dynamic envelope verbatim', () => {
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: GH_AW_DYNAMIC_ENCLAVE_POLICY_FIXTURE,
      }],
    })).toEqual([]);
  });

  it('rejects the superseded pre-gh-aw#58880 field names', () => {
    const legacyLimits = validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: dynamicEnclavePolicyFixture({
          limits: {
            timeout: 120,
            memoryLimit: '1g',
            cpuLimit: '1',
            pidsLimit: 128,
            tmpfsLimit: '256m',
            maxOutputBytes: 8192,
            maxTaskBytes: 4096,
          },
        }),
      }],
    });
    expect(legacyLimits.length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: dynamicEnclavePolicyFixture({
          quotas: { totalInvocations: 10, totalBytes: 1_000_000, totalSeconds: 3600 },
        }),
      }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: dynamicEnclavePolicyFixture({ auditLabels: { run: 'test-run' } }),
      }],
    }).length).toBeGreaterThan(0);
  });

  it('accepts a dynamic-only agent entry and rejects malformed dynamic envelopes', () => {
    expect(validateAwfFileConfig({
      enclaves: [{ agent: { model: 'gpt-5' }, dynamic: dynamicPolicy() }],
    })).toEqual([]);
    // dynamic on a script entry is rejected
    expect(validateAwfFileConfig({
      enclaves: [{ script: {}, dynamic: dynamicPolicy() }],
    }).length).toBeGreaterThan(0);
    // dynamic and repos together on the same entry are rejected
    expect(validateAwfFileConfig({
      enclaves: [{ agent: { model: 'gpt-5' }, repos: [repository], dynamic: dynamicPolicy() }],
    }).length).toBeGreaterThan(0);
    // an entry with neither repos nor dynamic is rejected
    expect(validateAwfFileConfig({
      enclaves: [{ agent: { model: 'gpt-5' } }],
    }).length).toBeGreaterThan(0);
    // unknown policy version fails closed
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: {
          ...dynamicPolicy(),
          githubPolicy: { version: 'github-repository-read-v2', tools: ['list_issues', 'issue_read'] },
        },
      }],
    }).length).toBeGreaterThan(0);
    // a wider tool set than the closed v1 pair fails closed
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: {
          ...dynamicPolicy(),
          githubPolicy: { version: 'github-repository-read-v1', tools: ['list_issues'] },
        },
      }],
    }).length).toBeGreaterThan(0);
    // an unknown field on the envelope fails closed
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: { ...dynamicPolicy(), unknownField: true },
      }],
    }).length).toBeGreaterThan(0);
    // a non-canonical (uppercase) selector fails closed
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: { ...dynamicPolicy(), allowedOwners: [], allowedRepositories: ['Octo-Org/Repo'] },
      }],
    }).length).toBeGreaterThan(0);
    // an empty or duplicated audit-label array fails closed
    expect(validateAwfFileConfig({
      enclaves: [{ agent: { model: 'gpt-5' }, dynamic: dynamicEnclavePolicyFixture({ auditLabels: [] }) }],
    }).length).toBeGreaterThan(0);
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: dynamicEnclavePolicyFixture({ auditLabels: ['dup', 'dup'] }),
      }],
    }).length).toBeGreaterThan(0);
    // quotas beyond the compiler's own bounds fail closed
    expect(validateAwfFileConfig({
      enclaves: [{
        agent: { model: 'gpt-5' },
        dynamic: dynamicEnclavePolicyFixture({
          quotas: { maxInvocations: 10_001, maxOutputBytes: 1, maxExecutionSeconds: 1 },
        }),
      }],
    }).length).toBeGreaterThan(0);
  });

  it('accepts enclaves[].server.browser on cloud-hypervisor and rejects invalid browser configs', () => {
    const image = `ghcr.io/example/app@sha256:${'a'.repeat(64)}`;
    const browserImage = `ghcr.io/example/browser@sha256:${'b'.repeat(64)}`;
    expect(validateAwfFileConfig({
      enclaves: [{
        server: {
          runtime: 'cloud-hypervisor',
          image,
          port: 8080,
          healthcheck: '/health',
          browser: {
            image: browserImage,
            runtime: 'cloud-hypervisor',
            limits: {
              memory_limit: '2g',
              cpu_limit: '2',
              shm_limit: '256m',
              max_static_asset_requests: 2048,
            },
          },
        },
      }],
    })).toEqual([]);

    // Non-cloud-hypervisor browser runtime fails closed in schema
    expect(validateAwfFileConfig({
      enclaves: [{
        server: {
          runtime: 'cloud-hypervisor',
          image,
          port: 8080,
          healthcheck: '/health',
          browser: { image: browserImage, runtime: 'docker' },
        },
      }],
    }).length).toBeGreaterThan(0);

    // Unpinned browser image fails closed in schema
    expect(validateAwfFileConfig({
      enclaves: [{
        server: {
          runtime: 'cloud-hypervisor',
          image,
          port: 8080,
          healthcheck: '/health',
          browser: { image: 'ghcr.io/example/browser:latest' },
        },
      }],
    }).length).toBeGreaterThan(0);
  });
});
