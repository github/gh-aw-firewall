import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GITHUB_TOKEN_ENV_VARS } from '../services/agent-environment/github-token-isolation';

jest.mock('fs', () => ({ ...jest.requireActual('fs'), chownSync: jest.fn() }));

/* eslint-disable @typescript-eslint/no-require-imports */
const containersRoot = path.join(__dirname, '..', '..', 'containers');
const {
  deriveEnclaveContainerSpec,
  ENCLAVE_INVOCATION_LABEL,
  ENCLAVE_RUN_LABEL,
  ENCLAVE_MAX_FILE_BYTES,
} = require(path.join(containersRoot, 'enclave', 'agent-executor', 'enclave-runner-spec.js'));
const { createEnclaveRunner } = require(path.join(
  containersRoot,
  'enclave',
  'agent-executor',
  'enclave-runner.js',
));
const { loadAgentConfig, loadServerConfig } = require(path.join(
  containersRoot,
  'enclave',
  'mcp-server',
  'config.js',
));
const { agentWorkspaceAdapter } = require(path.join(
  containersRoot,
  'enclave',
  'mcp-server',
  'agent-executor.js',
));
const { decodeCapability } = require(path.join(containersRoot, 'api-proxy', 'enclave-model-budget.js'));
/* eslint-enable @typescript-eslint/no-require-imports */

const trustedConfig = {
  hostWorkDir: '/daemon/private/enclave/work',
  hostSeedsDir: '/daemon/private/enclave/seeds',
  enclaveMountDir: '/agent',
  enclaveSeedPath: '/awf/seed',
  enclaveTaskPath: '/awf/task.txt',
  enclaveSchemaPath: '/awf/schema.json',
  enclaveSeccompPath: '/opt/awf/enclave-seccomp.json',
  enclaveImage: 'ghcr.io/github/awf/enclave-agent:pinned',
  enclaveUid: 65534,
  enclaveGid: 65534,
  enclaveHostname: 'enclave-agent',
  network: 'awf-enclave-agent',
  engine: 'copilot',
  profile: 'openai',
  model: 'trusted-model',
  apiEndpoint: 'http://172.31.0.30:10002',
  memoryLimit: '768m',
  tmpfsLimit: '96m',
  cpuLimit: '0.5',
  pidsLimit: 47,
  timeoutSeconds: 120,
  maxOutputBytes: 8192,
  runLabelKey: ENCLAVE_RUN_LABEL,
  invocationLabelKey: ENCLAVE_INVOCATION_LABEL,
  containerPrefix: 'awf-enclave-agent',
  githubGatewayContainer: 'awmg-mcpg',
};

describe('unified enclave agent runner specification', () => {
  function createTopologyTestRunner(
    stdout: (args: string[]) => string,
    configOverrides: { backend?: string; githubEnabled?: boolean } = {},
  ) {
    return createEnclaveRunner(
      { ...trustedConfig, backend: 'docker', ...configOverrides },
      {
        docker: {
          runDocker: async (args: string[]) => ({
            exitCode: 0,
            timedOut: false,
            stdout: stdout(args),
            stderr: '',
          }),
        },
      },
    );
  }

  const spec = deriveEnclaveContainerSpec({
    config: trustedConfig,
    runId: 'abcdef1234567890',
    invocationId: '0123456789abcdef',
    seedId: 'b'.repeat(32),
  });

  it('uses unified enclave labels so one reconcile pass covers both executors', () => {
    expect(spec.containerName).toBe('awf-enclave-agent-abcdef123456-0123456789abcdef');
    expect(spec.launchArgs).toEqual(expect.arrayContaining([
      '--label', 'awf.enclave.run=abcdef1234567890',
      '--label', 'awf.enclave.invocation=0123456789abcdef',
    ]));
    expect(spec.runListArgs).toContain('label=awf.enclave.run=abcdef1234567890');
    expect(spec.invocationListArgs).toContain('label=awf.enclave.invocation=0123456789abcdef');
  });

  it.each(['claude', 'codex'])('rejects GitHub credential mounts for %s before launch', engine => {
    for (const github of [{ githubEnabled: true }, { dynamicEnabled: true }]) {
      expect(() => deriveEnclaveContainerSpec({
        config: { ...trustedConfig, engine, ...github },
        runId: 'abcdef1234567890',
        invocationId: '0123456789abcdef',
        seedId: 'b'.repeat(32),
      })).toThrow(/require the Copilot enclave engine/);
    }
  });

  it('preserves every mandatory single-use isolation control', () => {
    expect(spec.launchArgs).toEqual(expect.arrayContaining([
      '--network', 'awf-enclave-agent',
      '--read-only',
      '--user', '0:0',
      '--cap-drop', 'ALL',
      '--cap-add', 'CHOWN',
      '--cap-add', 'DAC_OVERRIDE',
      '--cap-add', 'SETGID',
      '--cap-add', 'SETUID',
      '--security-opt', 'no-new-privileges:true',
      '--security-opt', 'seccomp=/opt/awf/enclave-seccomp.json',
      '--memory', '768m',
      '--memory-swap', '768m',
      '--cpus', '0.5',
      '--pids-limit', '47',
      '--ulimit', `fsize=${ENCLAVE_MAX_FILE_BYTES}`,
      '--shm-size', '96m',
      '--pull', 'never',
    ]));
    expect(spec.launchArgs).toEqual(expect.arrayContaining([
      '--env', 'AWF_ENCLAVE_AGENT_UID=65534',
      '--env', 'AWF_ENCLAVE_AGENT_GID=65534',
    ]));
    expect(spec.launchArgs).toContain('/tmp:rw,noexec,nosuid,nodev,size=96m');
    expect(spec.launchArgs.join(' ')).not.toMatch(/--tmpfs \/agent:/);
    expect(spec.launchArgs).toContain(
      '/daemon/private/enclave/work/0123456789abcdef/agent:/agent:rw',
    );
    expect(spec.launchArgs).toContain(`${trustedConfig.hostSeedsDir}/${'b'.repeat(32)}:/awf/seed:ro`);
    expect(spec.launchArgs).toContain(
      '/daemon/private/enclave/work/0123456789abcdef/out:/awf/out:rw',
    );
    expect(spec.launchArgs).toContain(
      '/daemon/private/enclave/work/0123456789abcdef/session.jsonl:/awf/session.jsonl:rw',
    );
    expect(spec.launchArgs).toContain('--entrypoint');
  });

  it('passes a signed invocation budget without passing the signing secret to the guest', () => {
    const secret = 'a'.repeat(64);
    const budgetSpec = deriveEnclaveContainerSpec({
      config: {
        ...trustedConfig,
        modelBudgetSecret: secret,
        maxModelRequests: 3,
        maxModelTokens: 128,
      },
      runId: 'abcdef1234567890',
      invocationId: '0123456789abcdef',
      seedId: 'b'.repeat(32),
    });
    const tokenEntry = budgetSpec.launchArgs.find((argument: string) =>
      argument.startsWith('COPILOT_TOKEN='),
    );
    const token = tokenEntry.slice('COPILOT_TOKEN='.length);

    expect(decodeCapability(token, secret)).toEqual({
      v: 1,
      invocationId: '0123456789abcdef',
      maxRequests: 3,
      maxTokens: 128,
    });
    expect(budgetSpec.launchArgs.join(' ')).not.toContain(secret);
    const providerEntry = budgetSpec.launchArgs.find((argument: string) =>
      argument.startsWith('COPILOT_PROVIDER_BEARER_TOKEN='),
    );
    const providerToken = providerEntry.slice('COPILOT_PROVIDER_BEARER_TOKEN='.length);
    expect(providerToken).not.toMatch(/^Bearer /);
    expect(decodeCapability(`Bearer ${providerToken}`, secret)).toEqual({
      v: 1,
      invocationId: '0123456789abcdef',
      maxRequests: 3,
      maxTokens: 128,
    });
  });

  it('mounts only the gateway agent identity for issues-read-v1', () => {
    const githubSpec = deriveEnclaveContainerSpec({
      config: {
        ...trustedConfig,
        githubEnabled: true,
        githubProfile: 'issues-read-v1',
        githubMcpUrl: 'http://172.31.0.40:8080/mcp/github',
        enclaveGithubAgentIdPath: '/run/awf-enclave-github/agent-id',
      },
      runId: 'abcdef1234567890',
      invocationId: '0123456789abcdef',
      seedId: 'b'.repeat(32),
    });
    expect(githubSpec.launchArgs).toEqual(expect.arrayContaining([
      '--env', 'AWF_ENCLAVE_AGENT_GITHUB_PROFILE=issues-read-v1',
      '--env', 'AWF_ENCLAVE_AGENT_GITHUB_MCP_URL=http://172.31.0.40:8080/mcp/github',
      '-v',
      '/daemon/private/enclave/work/0123456789abcdef/github-agent-id:' +
      '/run/awf-enclave-github/agent-id:ro',
    ]));
    expect(githubSpec.launchArgs.join(' ')).not.toMatch(/MCP_GATEWAY|githubCapabilityKey/);
    const envNames = githubSpec.launchArgs.flatMap((argument: string, index: number) =>
      argument === '--env' ? [githubSpec.launchArgs[index + 1].split('=', 1)[0]] : [],
    );
    for (const name of GITHUB_TOKEN_ENV_VARS.filter(name => name !== 'COPILOT_GITHUB_TOKEN')) {
      expect(envNames).not.toContain(name);
    }
  });

  it('never accepts an invocation-supplied control', () => {
    const hostile = deriveEnclaveContainerSpec({
      config: trustedConfig,
      runId: 'abcdef1234567890',
      invocationId: '0123456789abcdef',
      seedId: 'b'.repeat(32),
      request: {
        image: 'attacker/image',
        network: 'host',
        memoryLimit: '99g',
        mounts: ['/etc:/host'],
        model: 'attacker-model',
      },
    });
    expect(hostile.launchArgs).toEqual(spec.launchArgs);
    expect(spec.launchArgs.join(' ')).not.toMatch(/attacker|99g|--network host|\/etc:\/host/);
  });

  it('rejects an untrusted OCI runtime name and never downgrades gVisor', () => {
    expect(() => deriveEnclaveContainerSpec({
      config: trustedConfig,
      runId: 'abcdef1234567890',
      invocationId: '0123456789abcdef',
      seedId: 'b'.repeat(32),
      runtimeName: 'kata',
    })).toThrow(/Unsupported OCI runtime/);
    expect(deriveEnclaveContainerSpec({
      config: trustedConfig,
      runId: 'abcdef1234567890',
      invocationId: '0123456789abcdef',
      seedId: 'b'.repeat(32),
      runtimeName: 'runsc',
    }).launchArgs).toEqual(expect.arrayContaining(['--runtime', 'runsc']));
  });

  it('fails closed for an unimplemented enclave backend', () => {
    expect(() => createEnclaveRunner({ ...trustedConfig, backend: 'unsupported' }))
      .toThrow(/Unsupported enclave-agent backend/);
  });

  it.each([
    'false|bridge|172.31.0.0/24,|awf-enclave-agent-api-proxy@172.31.0.30/24,',
    'true|bridge|172.29.0.0/24,|awf-enclave-agent-api-proxy@172.31.0.30/24,',
    'true|overlay|172.31.0.0/24,|awf-enclave-agent-api-proxy@172.31.0.30/24,',
    'true|bridge|172.31.0.0/24,|unexpected@172.31.0.40/24,',
    'true|bridge|172.31.0.0/24,|awf-enclave-agent-api-proxy@172.31.0.30/24,unexpected@172.31.0.40/24,',
  ])('rejects a non-isolated dedicated network topology (%s)', async (networkTopology) => {
    const runner = createTopologyTestRunner(
      (args) => args[0] === 'network' ? networkTopology : '[]',
    );
    await expect(runner.assertAvailable()).rejects.toThrow(/unavailable or not isolated/);
  });

  it('accepts only the internal bridge network with the enclave subnet', async () => {
    const runner = createTopologyTestRunner(
      (args) => args[0] === 'network'
        ? 'true|bridge|172.31.0.0/24,|awf-enclave-agent-api-proxy@172.31.0.30/24,'
        : '[]',
    );
    await expect(runner.assertAvailable()).resolves.toBeUndefined();
  });

  it('requires shared mcpg as the second steady-state peer when enabled', async () => {
    const runner = createTopologyTestRunner(
      (args) => args[0] === 'network'
        ? 'true|bridge|172.31.0.0/24,|' +
          'awf-enclave-agent-api-proxy@172.31.0.30/24,' +
          'awmg-mcpg@172.31.0.40/24,'
        : '[]',
      { githubEnabled: true },
    );
    await expect(runner.assertAvailable()).resolves.toBeUndefined();
  });

  it('accepts the proxy-only startup topology before shared mcpg is attached', async () => {
    const runner = createTopologyTestRunner(
      (args) => args[0] === 'network'
        ? 'true|bridge|172.31.0.0/24,|awf-enclave-agent-api-proxy@172.31.0.30/24,'
        : '[]',
      { githubEnabled: true },
    );
    await expect(runner.assertAvailable()).resolves.toBeUndefined();
  });

  it('still requires shared mcpg immediately before an enclave launch', async () => {
    const runner = createEnclaveRunner(
      { ...trustedConfig, backend: 'docker', githubEnabled: true },
      {
        docker: {
          runDocker: async (args: string[]) => ({
            exitCode: 0,
            timedOut: false,
            stdout: args[0] === 'network'
              ? 'true|bridge|172.31.0.0/24,|awf-enclave-agent-api-proxy@172.31.0.30/24,'
              : '',
            stderr: '',
          }),
        },
      },
    );
    await expect(runner.runInvocation({
      runId: 'abcdef1234567890',
      invocationId: '0123456789abcdef',
      seedId: 'b'.repeat(32),
      deadlineMs: Date.now() + 1000,
    })).rejects.toThrow(/unavailable or not isolated/);
  });

  it('revalidates exact network membership immediately before every launch', async () => {
    const calls: string[][] = [];
    const runner = createEnclaveRunner(
      { ...trustedConfig, backend: 'docker' },
      {
        docker: {
          runDocker: async (args: string[]) => {
            calls.push(args);
            return {
              exitCode: 0,
              timedOut: false,
              stdout: args[0] === 'network'
                ? 'true|bridge|172.31.0.0/24,|unexpected@172.31.0.40/24,'
                : '',
              stderr: '',
            };
          },
        },
      },
    );
    await expect(runner.runInvocation({
      runId: 'abcdef1234567890',
      invocationId: '0123456789abcdef',
      seedId: 'b'.repeat(32),
      deadlineMs: Date.now() + 1000,
    })).rejects.toThrow(/unavailable or not isolated/);
    expect(calls.some((args) => args[0] === 'run')).toBe(false);
  });

  it('does not launch when network preflight consumes the remaining deadline', async () => {
    let now = 1_000;
    const calls: string[][] = [];
    const runner = createEnclaveRunner(
      { ...trustedConfig, backend: 'docker' },
      {
        nowMs: () => now,
        docker: {
          runDocker: async (args: string[]) => {
            calls.push(args);
            if (args[0] === 'network') {
              now = 2_001;
              return {
                exitCode: 0,
                timedOut: false,
                stdout: 'true|bridge|172.31.0.0/24,|' +
                  'awf-enclave-agent-api-proxy@172.31.0.30/24,',
                stderr: '',
              };
            }
            return { exitCode: 0, timedOut: false, stdout: '', stderr: '' };
          },
        },
      },
    );
    await expect(runner.runInvocation({
      runId: 'abcdef1234567890',
      invocationId: '0123456789abcdef',
      seedId: 'b'.repeat(32),
      deadlineMs: 2_000,
    })).rejects.toThrow(/deadline elapsed during network preflight/);
    expect(calls.some((args) => args[0] === 'run')).toBe(false);
  });

  describe('issues-read-v1 gateway identity', () => {
    it('copies only the compiler-issued enclave identity into an invocation', () => {
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-gateway-identity-'));
      try {
        const githubAgentId = 'enclaveAgentId0123456789abcdef012345';
        const layout = agentWorkspaceAdapter.createInvocationWorkspace({
          config: {
            workDir,
            auditDir: path.join(workDir, 'audit'),
            enclaveUid: 65534,
            enclaveGid: 65534,
            timeoutSeconds: 120,
            githubEnabled: true,
            githubAgentId,
          },
          runId: '0123456789abcdef0123456789abcdef',
          invocationId: 'abcdef1234567890',
          privateRepo: 'octo/private',
          schema: { type: 'object' },
          prompt: 'read one issue',
        });
        expect(fs.readFileSync(layout.githubAgentIdPath, 'utf8').trim()).toBe(githubAgentId);
        expect(fs.statSync(layout.githubAgentIdPath).mode & 0o777).toBe(0o400);
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true });
      }
    });
  });
});

describe('unified enclave agent server configuration', () => {
  const original = { ...process.env };

  afterEach(() => {
    process.env = { ...original };
  });

  function setEnv(overrides: Record<string, string> = {}): void {
    Object.assign(process.env, {
      AWF_ENCLAVE_PRIMARY_BACKEND: 'docker',
      AWF_ENCLAVE_AGENT_BACKEND: 'gvisor',
      AWF_ENCLAVE_AGENT_ENGINE: 'copilot',
      AWF_ENCLAVE_AGENT_PROFILE: 'anthropic',
      AWF_ENCLAVE_AGENT_MODEL: 'trusted-model',
      AWF_ENCLAVE_AGENT_IMAGE: 'image:pinned',
      AWF_ENCLAVE_AGENT_NETWORK: 'awf-enclave-agent',
      AWF_ENCLAVE_AGENT_API_ENDPOINT: 'http://172.31.0.30:10001',
      AWF_ENCLAVE_AGENT_HOST_WORK_DIR: '/daemon/private/enclave/work',
      AWF_ENCLAVE_AGENT_HOST_SEEDS_DIR: '/daemon/private/enclave/seeds',
      AWF_ENCLAVE_AGENT_TIMEOUT: '90',
      AWF_ENCLAVE_AGENT_MEMORY: '700m',
      AWF_ENCLAVE_AGENT_CPU: '0.25',
      AWF_ENCLAVE_AGENT_PIDS: '33',
      AWF_ENCLAVE_AGENT_TMPFS: '80m',
      AWF_ENCLAVE_AGENT_MAX_OUTPUT_BYTES: '4096',
      AWF_ENCLAVE_AGENT_MAX_PROMPT_BYTES: '2048',
      AWF_ENCLAVE_AGENT_MAX_INVOCATIONS: '3',
      ...overrides,
    });
  }

  const server = { auditDir: '/var/log/awf-enclave', primaryBackend: 'docker' };

  it('derives every enclave control from the trusted server environment', () => {
    setEnv();
    expect(loadAgentConfig(server)).toMatchObject({
      backend: 'gvisor',
      engine: 'copilot',
      profile: 'anthropic',
      model: 'trusted-model',
      network: 'awf-enclave-agent',
      apiEndpoint: 'http://172.31.0.30:10001',
      timeoutSeconds: 90,
      memoryLimit: '700m',
      cpuLimit: '0.25',
      pidsLimit: 33,
      tmpfsLimit: '80m',
      maxOutputBytes: 4096,
      maxPromptBytes: 2048,
      maxInvocations: 3,
      enclaveUid: 65534,
      enclaveGid: 65534,
      enclaveSeccompPath: '/opt/awf/enclave-seccomp.json',
      runLabelKey: 'awf.enclave.run',
      invocationLabelKey: 'awf.enclave.invocation',
      containerPrefix: 'awf-enclave-agent',
    });
  });

  it.each([
    ['AWF_ENCLAVE_AGENT_BACKEND', 'sbx'],
    ['AWF_ENCLAVE_AGENT_ENGINE', 'gemini'],
    ['AWF_ENCLAVE_AGENT_PROFILE', 'vertex'],
    ['AWF_ENCLAVE_AGENT_API_ENDPOINT', 'https://api.example.com'],
    ['AWF_ENCLAVE_AGENT_NETWORK', 'not a network!'],
    ['AWF_ENCLAVE_AGENT_CPU', '0'],
  ])('fails closed for an unsupported %s', (name, value) => {
    setEnv({ [name]: value });
    expect(() => loadAgentConfig(server)).toThrow();
  });

  it.each([
    ['claude', 'openai'],
    ['codex', 'anthropic'],
  ])('rejects %s with the %s profile', (engine, profile) => {
    setEnv({ AWF_ENCLAVE_AGENT_ENGINE: engine, AWF_ENCLAVE_AGENT_PROFILE: profile });
    expect(() => loadAgentConfig(server)).toThrow(/engine and provider profile do not match/);
  });

  it.each(['AWF_ENCLAVE_AGENT_MAX_MODEL_REQUESTS', 'AWF_ENCLAVE_AGENT_MAX_MODEL_TOKENS'])(
    'requires a trusted budget secret for %s',
    (limit) => {
      setEnv({ [limit]: '1', AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET: 'invalid' });
      expect(() => loadAgentConfig(server)).toThrow(/trusted proxy capability secret/);
    },
  );

  it('preserves valid model budget limits and secret', () => {
    const secret = 'a'.repeat(64);
    setEnv({
      AWF_ENCLAVE_AGENT_MAX_MODEL_REQUESTS: '12',
      AWF_ENCLAVE_AGENT_MAX_MODEL_TOKENS: '3456',
      AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET: secret,
    });
    expect(loadAgentConfig(server)).toMatchObject({
      maxModelRequests: 12,
      maxModelTokens: 3456,
      modelBudgetSecret: secret,
    });
  });

  const githubEnv = {
    AWF_ENCLAVE_AGENT_GITHUB_ENABLED: 'true',
    AWF_ENCLAVE_AGENT_GITHUB_PROFILE: 'issues-read-v1',
    AWF_ENCLAVE_AGENT_GITHUB_MCP_URL: 'http://172.31.0.40:8080/mcp/github',
    AWF_ENCLAVE_AGENT_GITHUB_GATEWAY_CONTAINER: 'awmg-mcpg',
    AWF_ENCLAVE_AGENT_GITHUB_AGENT_ID_PATH: '/run/awf-enclave-mcp/github-agent-id',
  };

  it.each([
    ['AWF_ENCLAVE_AGENT_GITHUB_PROFILE', 'unknown'],
    ['AWF_ENCLAVE_AGENT_GITHUB_MCP_URL', 'http://example.com/mcp/github'],
    ['AWF_ENCLAVE_AGENT_GITHUB_AGENT_ID_PATH', '/tmp/identity'],
    ['AWF_ENCLAVE_AGENT_GITHUB_GATEWAY_CONTAINER', ''],
  ])('rejects invalid %s before reading the identity', (name, value) => {
    setEnv({ ...githubEnv, [name]: value });
    const readFileSync = jest.fn();
    expect(() => loadAgentConfig(server, { readFileSync })).toThrow(name);
    expect(readFileSync).not.toHaveBeenCalled();
  });

  it('loads the compiler-issued GitHub MCP identity only from its fixed private file', () => {
    setEnv(githubEnv);
    const readFileSync = jest.fn(() => 'enclaveAgentId0123456789abcdef012345');
    const config = loadAgentConfig(server, { readFileSync });
    expect(readFileSync).toHaveBeenCalledTimes(1);
    expect(readFileSync).toHaveBeenCalledWith('/run/awf-enclave-mcp/github-agent-id', 'utf8');
    expect(config.githubAgentId).toBe('enclaveAgentId0123456789abcdef012345');
    expect(config.githubGatewayContainer).toBe('awmg-mcpg');
  });

  it.each([
    ['invalid characters', `${'a'.repeat(31)}!`],
    ['less than 32 characters', 'a'.repeat(31)],
    ['more than 128 characters', 'a'.repeat(129)],
  ])('rejects a GitHub MCP identity with %s', (_description, identity) => {
    setEnv(githubEnv);
    expect(() => loadAgentConfig(server, { readFileSync: () => identity })).toThrow(
      /Enclave GitHub MCP agent identity is invalid/,
    );
  });

  it.each([32, 128])('accepts a GitHub MCP identity with %i characters', length => {
    setEnv(githubEnv);
    const identity = 'a'.repeat(length);
    expect(loadAgentConfig(server, { readFileSync: () => `${identity}\n` }).githubAgentId).toBe(identity);
  });

  it('requires an AWF capability before serving either executor', () => {
    setEnv();
    expect(() => loadServerConfig({ readFileSync: () => 'not-a-capability' })).toThrow(
      /does not contain an AWF capability/,
    );
    expect(loadServerConfig({ readFileSync: () => 'a'.repeat(64) })).toMatchObject({
      primaryBackend: 'docker',
      listenHost: '0.0.0.0',
      listenPort: 8080,
      auditDir: '/var/log/awf-enclave',
    });
  });
});
