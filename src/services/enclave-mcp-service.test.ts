import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { parseImageTag } from '../image-tag';
import type { WrapperConfig } from '../types';
import {
  buildEnclaveMcpService,
  deriveDockerEnclaveRunnerConfig,
  enclaveMcpServiceTestHelpers,
} from './enclave-mcp-service';
import { generateDockerCompose } from '../compose-generator';
import { resolveEnclavePaths } from '../enclave/paths';
import { buildEnclaveMcpgUpstreamContract } from '../enclave/gateway-contract';
import { typedDynamicEnclavePolicyFixture } from '../enclave/dynamic-policy.test-utils';
import type { EnclaveRepository, RawEnclaveEntry } from '../types/enclave-options';
import { withEnv } from './service-test-setup.test-utils';

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-enclave-mcp-service-test-'));

function config(overrides: Partial<WrapperConfig> = {}): WrapperConfig {
  return {
    workDir,
    imageRegistry: 'ghcr.io/github/gh-aw-firewall',
    imageTag: 'latest',
    agentCommand: 'echo test',
    allowedDomains: [],
    enclaves: normalizeEnclavesConfig([
      { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]),
    ...overrides,
  } as WrapperConfig;
}

const ghcr = {
  useGHCR: true,
  registry: 'ghcr.io/github/gh-aw-firewall',
  parsedTag: parseImageTag('v1'),
  projectRoot: '/repo',
};

describe('buildEnclaveMcpService', () => {
  afterAll(() => fs.rmSync(workDir, { recursive: true, force: true }));

  it('routes only the HTTP tool and mounts the private channel only in the broker', () => {
    const image = `ghcr.io/example/service@sha256:${'a'.repeat(64)}`;
    const wrapper = config({
      enclaves: normalizeEnclavesConfig([{ server: { image, port: 3000, healthcheck: '/' } }]),
    });
    expect(buildEnclaveMcpgUpstreamContract(wrapper).server.tools).toEqual(['enclave_http_request']);
    const { services } = generateDockerCompose(wrapper, {
      subnet: '172.30.0.0/24', squidIp: '172.30.0.10', agentIp: '172.30.0.20',
    });
    const broker = services['enclave-mcp-server'];
    expect(broker.environment).toMatchObject({
      AWF_ENCLAVE_SERVER_SOCKET: '/run/awf-server/http.sock',
      AWF_ENCLAVE_SERVER_RUNTIME: 'cloud-hypervisor',
      AWF_ENCLAVE_SEED_MAP_ENABLED: 'false',
    });
    const { hostExecutorDir } = resolveEnclavePaths(workDir);
    expect(broker.volumes).toContain(`${hostExecutorDir}:/run/awf-server:ro`);
    expect(JSON.stringify(broker)).not.toContain('docker.sock');
    expect(JSON.stringify(services.agent)).not.toContain(hostExecutorDir);
    expect(JSON.stringify(services)).not.toContain(image);
  });

  it('wires AWF_ENCLAVE_BROWSER_SOCKET and declarative browser tools when server.browser is enabled', () => {
    const serverImage = `ghcr.io/example/service@sha256:${'a'.repeat(64)}`;
    const browserImage = `ghcr.io/example/browser@sha256:${'b'.repeat(64)}`;
    const wrapper = config({
      enclaves: normalizeEnclavesConfig([{
        server: {
          image: serverImage,
          runtime: 'cloud-hypervisor',
          port: 3000,
          healthcheck: '/',
          browser: { image: browserImage, runtime: 'cloud-hypervisor' },
        },
      }]),
    });
    expect(buildEnclaveMcpgUpstreamContract(wrapper).server.tools).toEqual([
      'enclave_http_request',
      'enclave_browser_run',
      'enclave_browser_open',
      'enclave_browser_action',
      'enclave_browser_close',
    ]);
    const result = buildEnclaveMcpService({
      config: wrapper,
      imageConfig: ghcr,
      networkConfig: {
        subnet: '172.30.0.0/24', squidIp: '172.30.0.10', agentIp: '172.30.0.20',
      },
    });
    expect(result.service.environment).toMatchObject({
      AWF_ENCLAVE_SERVER_SOCKET: '/run/awf-server/http.sock',
      AWF_ENCLAVE_SERVER_RUNTIME: 'cloud-hypervisor',
      AWF_ENCLAVE_BROWSER_SOCKET: '/run/awf-server/browser.sock',
    });
    const { hostExecutorDir } = resolveEnclavePaths(workDir);
    expect(result.service.volumes).toContain(`${hostExecutorDir}:/run/awf-server:ro`);
    expect(JSON.stringify(result)).not.toContain(browserImage);
  });

  it('preserves image and path helpers through the original module export', () => {
    expect(enclaveMcpServiceTestHelpers).toEqual({
      ENCLAVE_SCRIPT_IMAGE_NAME: 'enclave-script',
      ENCLAVE_AGENT_IMAGE_NAME: 'enclave-agent',
      ENCLAVE_MCP_SERVER_IMAGE_NAME: 'enclave-mcp-server',
      LOCAL_ENCLAVE_SCRIPT_IMAGE: 'awf-enclave-script:local',
      LOCAL_ENCLAVE_AGENT_IMAGE: 'awf-enclave-agent:local',
      LOCAL_ENCLAVE_MCP_SERVER_IMAGE: 'awf-enclave-mcp-server:local',
      resolveAgentImage: expect.any(Function),
      resolveScriptImage: expect.any(Function),
      resolveServerImage: expect.any(Function),
      toDaemonVisiblePath: expect.any(Function),
    });
    const pinnedImages = { ...ghcr, resolveImage: (name: string) => `registry.test/${name}@sha256:${'a'.repeat(64)}` };
    for (const [name, resolve] of [
      ['enclave-script', enclaveMcpServiceTestHelpers.resolveScriptImage],
      ['enclave-agent', enclaveMcpServiceTestHelpers.resolveAgentImage],
    ] as const) {
      expect(resolve(pinnedImages)).toEqual({
        imageRef: pinnedImages.resolveImage(name),
        source: { image: pinnedImages.resolveImage(name) },
      });
      expect(resolve(pinnedImages, 'reviewed:test')).toEqual({
        imageRef: 'reviewed:test', source: { image: 'reviewed:test' },
      });
    }
    expect(enclaveMcpServiceTestHelpers.resolveServerImage(pinnedImages))
      .toEqual({ image: pinnedImages.resolveImage('enclave-mcp-server') });
    expect(enclaveMcpServiceTestHelpers.toDaemonVisiblePath('/workspace', '/host')).toBe('/host/workspace');
  });

  it.each(['docker', 'gvisor'] as const)('retains both executor contributions for %s', (runtime) => {
    const repos: EnclaveRepository[] = [{ repo: 'octo/private', sensitivity: 'internal' }];
    const result = buildEnclaveMcpService({
      config: config({
        enableApiProxy: true,
        enclaves: normalizeEnclavesConfig([
          { script: { maxScriptBytes: 4096 }, runtime, repos, timeout: 12 },
          { agent: { model: 'trusted-model', maxTaskBytes: 2048 }, runtime, repos, timeout: 24 },
        ]),
      }),
      imageConfig: ghcr,
      networkConfig: {
        subnet: '172.30.0.0/24', squidIp: '172.30.0.10', agentIp: '172.30.0.20', proxyIp: '172.30.0.30',
      },
    });
    expect(result.service.depends_on).toEqual({
      'enclave-script-image': { condition: 'service_completed_successfully' },
      'enclave-agent-image': { condition: 'service_completed_successfully' },
      'enclave-agent-api-proxy': { condition: 'service_healthy' },
    });
    expect(result.service.environment).toMatchObject({
      AWF_ENCLAVE_SCRIPT_ENABLED: 'true',
      AWF_ENCLAVE_AGENT_ENABLED: 'true',
      AWF_ENCLAVE_BACKEND: runtime,
      AWF_ENCLAVE_AGENT_BACKEND: runtime,
      AWF_ENCLAVE_TIMEOUT: '12',
      AWF_ENCLAVE_AGENT_TIMEOUT: '24',
      AWF_ENCLAVE_MAX_SCRIPT_BYTES: '4096',
      AWF_ENCLAVE_AGENT_MAX_PROMPT_BYTES: '2048',
      AWF_ENCLAVE_IMAGE: 'ghcr.io/github/gh-aw-firewall/enclave-script:v1',
      AWF_ENCLAVE_AGENT_IMAGE: 'ghcr.io/github/gh-aw-firewall/enclave-agent:v1',
    });
    expect(result.scriptImageService).toBeDefined();
    expect(result.agentImageService).toBeDefined();
    expect(result.agentApiProxyService).toBeDefined();
  });

  it('builds a gateway-only no-egress server without exposing it to the primary agent', () => {
    const result = buildEnclaveMcpService({ config: config(), imageConfig: ghcr });
    expect(result.scriptImageService!).toMatchObject({
      image: 'ghcr.io/github/gh-aw-firewall/enclave-script:v1',
      network_mode: 'none',
      entrypoint: ['/bin/true'],
    });
    expect(result.service).toMatchObject({
      container_name: 'awf-enclave-mcp-server',
      image: 'ghcr.io/github/gh-aw-firewall/enclave-mcp-server:v1',
      mem_limit: '1g',
      memswap_limit: '1g',
      depends_on: {
        'enclave-script-image': { condition: 'service_completed_successfully' },
      },
      networks: {
        'awf-enclave-mcp-control': {
          aliases: ['awf-enclave-mcp'],
        },
      },
    });
    expect(result.service).not.toHaveProperty('network_mode');
    expect(result.service).not.toHaveProperty('ports');
    const environment = result.service.environment as Record<string, string>;
    expect(environment.AWF_ENCLAVE_MAX_SCRIPT_BYTES).toBe('65536');
    expect(environment.AWF_ENCLAVE_CAPABILITY_PATH).toBe('/run/awf-enclave-mcp/auth-token');
    expect(Object.keys(environment).some((key) => /TOKEN|REPO|SENSITIVITY/.test(key))).toBe(false);
  });

  it('derives all sandbox controls from trusted configuration', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        script: {
          maxScriptBytes: 4096,
        },
        runtime: 'gvisor',
        memoryLimit: '256m',
        cpuLimit: '0.5',
        pidsLimit: 32,
        tmpfsLimit: '24m',
        maxOutputBytes: 2048,
        maxInvocations: 3,
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
        timeout: 12,
      },
    ]);
    const result = buildEnclaveMcpService({
      config: config({ enclaves }),
      imageConfig: ghcr,
    });
    expect(result.service.environment).toMatchObject({
      AWF_ENCLAVE_BACKEND: 'gvisor',
      AWF_ENCLAVE_TIMEOUT: '12',
      AWF_ENCLAVE_MEMORY: '256m',
      AWF_ENCLAVE_CPU: '0.5',
      AWF_ENCLAVE_PIDS: '32',
      AWF_ENCLAVE_TMPFS: '24m',
      AWF_ENCLAVE_MAX_OUTPUT_BYTES: '2048',
      AWF_ENCLAVE_MAX_SCRIPT_BYTES: '4096',
      AWF_ENCLAVE_MAX_INVOCATIONS: '3',
    });
    const paths = resolveEnclavePaths(workDir);
    expect(result.service.volumes).toEqual(expect.arrayContaining([
      '/var/run/docker.sock:/var/run/docker.sock:rw',
      `${paths.seedsDir}:/srv/awf/seeds:ro`,
      `${paths.workDir}:/srv/awf/work:rw`,
    ]));
    expect(JSON.stringify(result.service.volumes)).not.toContain('/run/awf-enclave-host-executor');
    expect(() => deriveDockerEnclaveRunnerConfig(config({ enclaves }), ghcr, 'script'))
      .toThrow(/enabled Docker entry/);
  });

  it('uses daemon-visible paths consistently for a gVisor script broker', () => {
    const wrapper = config({
      dockerHostPathPrefix: '/host',
      awfDockerHost: 'unix:///run/custom/docker.sock',
      maxNumToolCalls: 7,
      enclaves: normalizeEnclavesConfig([{
        script: {}, runtime: 'gvisor',
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      }]),
    });
    const { service } = buildEnclaveMcpService({ config: wrapper, imageConfig: ghcr });
    const { workDir: executorWorkDir } = resolveEnclavePaths(workDir);
    expect(service.environment).toMatchObject({
      AWF_ENCLAVE_HOST_WORK_DIR: `/host${executorWorkDir}`,
      AWF_ENCLAVE_MAX_TOOL_CALLS: '7',
    });
    expect(service.environment).not.toHaveProperty('AWF_ENCLAVE_AGENT_HOST_WORK_DIR');
    expect(service.volumes).toEqual(expect.arrayContaining([
      `/host${executorWorkDir}:/srv/awf/work:rw`,
      '/host/run/custom/docker.sock:/var/run/docker.sock:rw',
    ]));
  });

  it('mounts the gVisor dynamic agent channel without static seeds', () => {
    const wrapper = config({
      dockerHostPathPrefix: '/host',
      awfDockerHost: 'unix:///run/custom/docker.sock',
      enableApiProxy: true,
      enclaves: normalizeEnclavesConfig([{
        agent: { model: 'trusted-model' }, runtime: 'gvisor',
        dynamic: typedDynamicEnclavePolicyFixture() as never,
      }]),
    });
    const service = withEnv({
      AWF_ENCLAVE_MCP_GATEWAY_CONTAINER: 'compiler-mcpg',
      AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT: 'http://127.0.0.1:8080',
      AWF_ENCLAVE_MCP_GATEWAY_IDENTITY: 'primary-agent',
    }, () => buildEnclaveMcpService({
      config: wrapper, imageConfig: ghcr,
      networkConfig: {
        subnet: '172.30.0.0/24', squidIp: '172.30.0.10', agentIp: '172.30.0.20', proxyIp: '172.30.0.30',
      },
    }).service);
    const paths = resolveEnclavePaths(workDir);
    const volumes = service.volumes as string[];
    expect(service.environment).toMatchObject({
      AWF_ENCLAVE_AGENT_HOST_WORK_DIR: `/host${paths.workDir}`,
      AWF_ENCLAVE_AGENT_DYNAMIC_CHANNEL_DIR: '/run/awf-enclave-delegation',
      AWF_ENCLAVE_SEED_MAP_ENABLED: 'false',
    });
    expect(service.environment).not.toHaveProperty('AWF_ENCLAVE_AGENT_HOST_SEEDS_DIR');
    expect(service.environment).not.toHaveProperty('AWF_ENCLAVE_AGENT_GITHUB_AGENT_ID_PATH');
    expect(volumes).toEqual(expect.arrayContaining([
      `/host${paths.workDir}:/srv/awf/work:rw`,
      `/host${paths.delegationChannelDir}:/run/awf-enclave-delegation:rw`,
      '/host/run/custom/docker.sock:/var/run/docker.sock:rw',
    ]));
    expect(volumes.some((volume) => volume.includes('/srv/awf/seeds'))).toBe(false);
    expect(volumes.some((volume) => volume.includes('/srv/awf/seed-map.json'))).toBe(false);
    expect(volumes.some((volume) => volume.startsWith(`/host${paths.githubAgentIdPath}:`))).toBe(false);
  });

  it('mounts the gVisor GitHub identity and static seeds with matching paths', () => {
    const wrapper = config({
      dockerHostPathPrefix: '/host',
      awfDockerHost: 'unix:///run/custom/docker.sock',
      enableApiProxy: true,
      enclaves: normalizeEnclavesConfig([{
        agent: { model: 'trusted-model', github: { cli: 'issues-read-v1' } }, runtime: 'gvisor',
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      }]),
    });
    const service = withEnv({
      AWF_ENCLAVE_MCP_GATEWAY_CONTAINER: 'compiler-mcpg',
      AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT: 'http://127.0.0.1:8080',
      AWF_ENCLAVE_MCP_GATEWAY_IDENTITY: 'primary-agent',
      AWF_ENCLAVE_GITHUB_MCP_AGENT_ID: 'enclave-agent',
    }, () => buildEnclaveMcpService({
      config: wrapper, imageConfig: ghcr,
      networkConfig: {
        subnet: '172.30.0.0/24', squidIp: '172.30.0.10', agentIp: '172.30.0.20', proxyIp: '172.30.0.30',
      },
    }).service);
    const paths = resolveEnclavePaths(workDir);
    const volumes = service.volumes as string[];
    expect(service.environment).toMatchObject({
      AWF_ENCLAVE_AGENT_HOST_WORK_DIR: `/host${paths.workDir}`,
      AWF_ENCLAVE_AGENT_HOST_SEEDS_DIR: `/host${paths.seedsDir}`,
      AWF_ENCLAVE_AGENT_GITHUB_AGENT_ID_PATH: '/run/awf-enclave-mcp/github-agent-id',
      AWF_ENCLAVE_SEED_MAP_ENABLED: 'true',
    });
    expect(service.environment).not.toHaveProperty('AWF_ENCLAVE_AGENT_DYNAMIC_CHANNEL_DIR');
    expect(volumes).toEqual(expect.arrayContaining([
      `/host${paths.workDir}:/srv/awf/work:rw`,
      `/host${paths.seedsDir}:/srv/awf/seeds:ro`,
      `/host${paths.seedMapPath}:/srv/awf/seed-map.json:ro`,
      `/host${paths.githubAgentIdPath}:/run/awf-enclave-mcp/github-agent-id:ro`,
      '/host/run/custom/docker.sock:/var/run/docker.sock:rw',
    ]));
    expect(volumes.some((volume) => volume.startsWith(`/host${paths.delegationChannelDir}:`))).toBe(false);
  });

  it('keeps Docker launch authority on the host while preserving configurable images and resources', () => {
    const wrapper = config({
      dockerHostPathPrefix: '/host',
      enclaves: normalizeEnclavesConfig([{
        script: { maxScriptBytes: 4096 }, runtime: 'docker', image: 'reviewed-script:test',
        memoryLimit: '256m', cpuLimit: '0.5', pidsLimit: 32, tmpfsLimit: '24m',
        timeout: 12, maxOutputBytes: 2048, maxInvocations: 3,
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      }]),
    });
    const result = buildEnclaveMcpService({ config: wrapper, imageConfig: ghcr });
    const paths = resolveEnclavePaths(workDir);
    expect(result.service.environment).toMatchObject({
      AWF_ENCLAVE_BACKEND: 'docker', AWF_ENCLAVE_ENTRY_ID: 'script',
    });
    expect(result.service.environment).not.toHaveProperty('AWF_ENCLAVE_HOST_WORK_DIR');
    expect(result.service.volumes).toEqual(expect.arrayContaining([
      `/host${paths.hostExecutorDir}:/run/awf-enclave-host-executor:ro`,
      `/host${paths.seedMapPath}:/srv/awf/seed-map.json:ro`,
      `/host${paths.capabilityPath}:/run/awf-enclave-mcp/auth-token:ro`,
    ]));
    for (const forbidden of ['docker.sock', paths.workDir, paths.seedsDir, paths.runDir + ':']) {
      expect(JSON.stringify(result.service.volumes)).not.toContain(forbidden);
    }
    expect(JSON.stringify(result.service)).not.toContain(path.join(paths.root, 'docker-enclave-seccomp.json'));
    expect(deriveDockerEnclaveRunnerConfig(wrapper, ghcr, 'script')).toMatchObject({
      queryImage: 'reviewed-script:test', querySeccompPath: path.join(paths.root, 'docker-enclave-seccomp.json'),
      seedsDir: paths.seedsDir, workDir: paths.workDir, hostWorkDir: `/host${paths.workDir}`,
      timeoutSeconds: 12, memoryLimit: '256m', cpuLimit: '0.5', pidsLimit: 32,
      tmpfsLimit: '24m', maxOutputBytes: 2048, maxScriptBytes: 4096, maxInvocations: 3,
    });
  });

  it('requires a budget-capable dedicated proxy when model ceilings are configured', () => {
    const enclaves = normalizeEnclavesConfig([
      {
        agent: { engine: 'copilot', model: 'trusted-model', maxModelRequests: 2, maxModelTokens: 128 },
        runtime: 'docker',
        repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
      },
    ]);
    const wrapper = config({ enclaves, enableApiProxy: true });
    const result = buildEnclaveMcpService({
      config: wrapper,
      imageConfig: ghcr,
      networkConfig: {
        subnet: '172.30.0.0/24', squidIp: '172.30.0.10', agentIp: '172.30.0.20', proxyIp: '172.30.0.30',
      },
    });
    const runnerConfig = deriveDockerEnclaveRunnerConfig(wrapper, ghcr, 'agent');
    const secret = runnerConfig.modelBudgetSecret;
    const proxy = result.agentApiProxyService!;
    const proxyEnvironment = proxy.environment as Record<string, string>;

    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(runnerConfig).toMatchObject({
      engine: 'copilot', model: 'trusted-model',
      enclaveImage: 'ghcr.io/github/gh-aw-firewall/enclave-agent:v1',
      apiEndpoint: 'http://172.31.0.30:10002',
      network: 'awf-enclave-agent', maxModelRequests: 2, maxModelTokens: 128,
    });
    expect(result.service.environment).not.toHaveProperty('AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET');
    expect(proxyEnvironment.AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET).toBe(secret);
    expect(proxyEnvironment.AWF_ENCLAVE_PROXY_DIAGNOSTICS).toBe('1');
    expect(proxyEnvironment.AWF_ENCLAVE_AGENT_PROXY).toBe('1');
    expect((proxy.healthcheck as { test: string[] }).test.join(' '))
      .toContain('model_budget_enforcement');
  });

  it('enables only the dedicated proxy response audit without optional model ceilings', () => {
    const compose = generateDockerCompose(config({
      enableApiProxy: true,
      enclaves: normalizeEnclavesConfig([{
        agent: { engine: 'copilot', model: 'trusted-model' }, runtime: 'docker',
        repos: [{ repo: 'octo/public', sensitivity: 'public' }],
      }]),
    }), { subnet: '172.30.0.0/24', squidIp: '172.30.0.10', agentIp: '172.30.0.20', proxyIp: '172.30.0.30' });
    const services = compose.services;
    expect(services['enclave-agent-api-proxy'].environment).toMatchObject({
      AWF_ENCLAVE_PROXY_DIAGNOSTICS: '1',
      AWF_ENCLAVE_AGENT_PROXY: '1',
    });
    expect(services['enclave-agent-api-proxy'].environment)
      .not.toHaveProperty('AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET');
    expect(services['api-proxy'].environment).not.toHaveProperty('AWF_ENCLAVE_PROXY_DIAGNOSTICS');
    expect(services['api-proxy'].environment).not.toHaveProperty('AWF_ENCLAVE_AGENT_PROXY');
  });

  it('fails closed for the not-yet-proven sbx script runtime', () => {
    const enclaves = normalizeEnclavesConfig([
      { script: {}, runtime: 'sbx', repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]);
    expect(() => buildEnclaveMcpService({ config: config({ enclaves }), imageConfig: ghcr }))
      .toThrow(/sbx script enclave capability is not yet available/);
  });

  it.each(['script', 'agent', 'both'] as const)(
    'routes static Cloud Hypervisor %s only through the private host channel',
    (kind) => {
      const repos: EnclaveRepository[] = [{ repo: 'octo/private', sensitivity: 'internal' }];
      const entries: RawEnclaveEntry[] = [];
      if (kind !== 'agent') entries.push({ script: {}, runtime: 'cloud-hypervisor', repos });
      if (kind !== 'script') {
        entries.push({
          agent: { engine: 'copilot', model: 'gpt-4.1', maxModelRequests: 2 },
          runtime: 'cloud-hypervisor',
          repos,
        });
      }
      const enclaves = normalizeEnclavesConfig(entries);
      const result = buildEnclaveMcpService({
        config: config({ enclaves, enableApiProxy: true, containerRuntime: 'cloud-hypervisor' }),
        imageConfig: ghcr,
        networkConfig: {
          subnet: '172.30.0.0/24', squidIp: '172.30.0.10', agentIp: '172.30.0.20', proxyIp: '172.30.0.30',
        },
      });
      expect(result.scriptImageService).toBeUndefined();
      expect(result.agentImageService).toBeUndefined();
      const environment = result.service.environment as Record<string, string>;
      expect(environment.AWF_ENCLAVE_PRIMARY_BACKEND).toBe('cloud-hypervisor');
      expect(environment.AWF_ENCLAVE_IMAGE).toBeUndefined();
      expect(environment.AWF_ENCLAVE_AGENT_IMAGE).toBeUndefined();
      expect(environment.AWF_ENCLAVE_HOST_WORK_DIR).toBeUndefined();
      expect(environment.AWF_ENCLAVE_AGENT_HOST_WORK_DIR).toBeUndefined();
      expect(environment.AWF_ENCLAVE_AGENT_HOST_SEEDS_DIR).toBeUndefined();
      if (kind !== 'agent') expect(environment.AWF_ENCLAVE_ENTRY_ID).toBe('script');
      if (kind !== 'script') {
        expect(environment.AWF_ENCLAVE_AGENT_ENTRY_ID).toBe('agent');
        expect(environment.AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET).toBeUndefined();
        const proxyEnvironment = result.agentApiProxyService!.environment as Record<string, string>;
        expect(proxyEnvironment.AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET).toMatch(/^[0-9a-f]{64}$/);
      }
      const paths = resolveEnclavePaths(workDir);
      const volumes = result.service.volumes as string[];
      expect(volumes).toContain(
        `${paths.hostExecutorDir}:/run/awf-enclave-host-executor:ro`,
      );
      expect(volumes.some((volume) => volume.includes('docker.sock'))).toBe(false);
      expect(volumes.some((volume) => volume.startsWith(`${paths.seedsDir}:`))).toBe(false);
      expect(volumes.some((volume) => volume.startsWith(`${paths.workDir}:`))).toBe(false);
      expect(volumes.some((volume) => volume.startsWith(`${paths.hostExecutorJournalDir}:`))).toBe(false);
      expect(volumes).toContain(`${paths.seedMapPath}:/srv/awf/seed-map.json:ro`);
    },
  );

  it('rejects mixed Cloud Hypervisor and container enclave runtimes', () => {
    const repos: EnclaveRepository[] = [{ repo: 'octo/private', sensitivity: 'internal' }];
    const enclaves = normalizeEnclavesConfig([
      { script: {}, runtime: 'cloud-hypervisor', repos },
      { agent: { engine: 'copilot', model: 'gpt-4.1' }, runtime: 'docker', repos },
    ]);
    expect(() => buildEnclaveMcpService({
      config: config({ enclaves, enableApiProxy: true }), imageConfig: ghcr,
    })).toThrow(/cannot be mixed/);
  });

  it.each(['docker', 'gvisor'] as const)(
    'rejects a %s script sharing its broker with the other container backend',
    (runtime) => {
      const repos: EnclaveRepository[] = [{ repo: 'octo/private', sensitivity: 'internal' }];
      const enclaves = normalizeEnclavesConfig([
        { script: {}, runtime, repos },
        { agent: { engine: 'copilot', model: 'gpt-4.1' }, runtime: runtime === 'docker' ? 'gvisor' : 'docker', repos },
      ]);
      expect(() => buildEnclaveMcpService({
        config: config({ enclaves, enableApiProxy: true }), imageConfig: ghcr,
      })).toThrow(/cannot share a broker/);
    },
  );

  it.each(['script', 'agent'] as const)('rejects a custom %s image for Cloud Hypervisor', (kind) => {
    const repos: EnclaveRepository[] = [{ repo: 'octo/private', sensitivity: 'internal' }];
    const entry: RawEnclaveEntry = kind === 'script'
      ? { script: {}, runtime: 'cloud-hypervisor', image: 'custom:latest', repos }
      : { agent: { engine: 'copilot', model: 'gpt-4.1' }, runtime: 'cloud-hypervisor', image: 'custom:latest', repos };
    expect(() => buildEnclaveMcpService({
      config: config({ enclaves: normalizeEnclavesConfig([entry]), enableApiProxy: true }),
      imageConfig: ghcr,
    })).toThrow(/static entries and release-attested artifacts/);
  });

  it('assembles the service without primary-agent mounts or dependency wiring', () => {
    // generateDockerCompose materializes a chroot hosts stage under the work
    // directory, so this assertion needs a real one.
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-enclave-script-compose-'));
    let compose;
    try {
      compose = generateDockerCompose(config({
        workDir,
        agentCommand: 'echo enclave',
        allowedDomains: [],
      } as Partial<WrapperConfig>), {
        subnet: '172.30.0.0/24',
        squidIp: '172.30.0.10',
        agentIp: '172.30.0.20',
      });
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
    expect(compose.services['enclave-script-image']).toBeDefined();
    expect(compose.services['enclave-mcp-server']).toBeDefined();
    expect(compose.networks['awf-enclave-mcp-control']).toMatchObject({
      name: 'awf-enclave-mcp-control',
      internal: true,
    });
    const agent = compose.services.agent as unknown as Record<string, unknown>;
    expect((agent.depends_on as Record<string, unknown>)['enclave-mcp-server']).toBeUndefined();
    expect(JSON.stringify(agent.volumes)).not.toContain('awf-enclave-control');
    expect(JSON.stringify(agent.environment)).not.toContain('AWF_ENCLAVE');
    expect(JSON.stringify(agent)).not.toContain('awf-enclave-mcp');
    expect(JSON.stringify((agent as { networks?: unknown }).networks)).not.toContain(
      'awf-enclave-mcp-control',
    );
  });

  it('assembles unified CH supporting services without a Compose workload or Docker socket', () => {
    const compose = generateDockerCompose(config({
      containerRuntime: 'cloud-hypervisor',
      networkIsolation: true,
      enableApiProxy: true,
      enclaves: normalizeEnclavesConfig([
        { script: {}, runtime: 'cloud-hypervisor', repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
        {
          agent: { engine: 'copilot', model: 'gpt-4.1' }, runtime: 'cloud-hypervisor',
          repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
        },
      ]),
    }), {
      subnet: '172.30.0.0/24', squidIp: '172.30.0.10',
      agentIp: '172.30.0.20', proxyIp: '172.30.0.30',
    });
    expect(compose.services.agent).toBeUndefined();
    expect(compose.services['iptables-init']).toBeUndefined();
    expect(compose.services['enclave-script-image']).toBeUndefined();
    expect(compose.services['enclave-agent-image']).toBeUndefined();
    expect(compose.services['squid-proxy']).toBeDefined();
    expect(compose.services['api-proxy']).toBeDefined();
    expect(compose.services['enclave-agent-api-proxy']).toBeDefined();
    const broker = compose.services['enclave-mcp-server'];
    expect(broker.environment).toMatchObject({
      AWF_ENCLAVE_PRIMARY_BACKEND: 'cloud-hypervisor',
      AWF_ENCLAVE_BACKEND: 'cloud-hypervisor',
      AWF_ENCLAVE_AGENT_BACKEND: 'cloud-hypervisor',
    });
    expect(Object.keys(broker.networks ?? {})).toEqual(['awf-enclave-mcp-control']);
    expect(JSON.stringify(broker.volumes)).not.toContain('docker.sock');
    expect(JSON.stringify(broker.volumes)).not.toContain(resolveEnclavePaths(workDir).seedsDir);
  });
});
