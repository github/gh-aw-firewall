import { runMainWorkflow } from './cli-workflow';
import { beginSessionArtifact } from './session-artifact';
jest.mock('./session-artifact', () => ({
  ...jest.requireActual('./session-artifact'),
  beginSessionArtifact: jest.fn().mockReturnValue(true),
}));
import { WrapperConfig } from './types';
import { HostAccessConfig } from './host-iptables';
import { normalizeEnclavesConfig } from './parsers/enclave-parser';
import { getEnclaveStartupProgress, initializeEnclaveStartupProgress } from './enclave/startup-progress';
import { typedDynamicEnclavePolicyFixture } from './enclave/dynamic-policy.test-utils';
jest.mock('./harness-observation', () => ({ observeHarness: jest.fn().mockResolvedValue(undefined) }));
jest.mock('./private-host-sockets', () => ({ preparePrivateHostSocketIsolation: jest.fn() }));
import { preparePrivateHostSocketIsolation } from './private-host-sockets';
jest.mock('./agent-runtime-start');
import { ensureAgentRuntimeStartMarker } from './agent-runtime-start';
import { runtimeUsesComposeAgent } from './container-runtime';

jest.mock('./topology', () => ({
  TOPOLOGY_NETWORK_NAME: 'awf-net',
  getTopologyContainerIps: jest.fn(),
  patchComposeWithTopologyHosts: jest.fn(),
  connectTopologyContainers: jest.fn(),
  assertTopologySupported: jest.fn(),
}));

jest.mock('./container-runtime', () => ({
  runtimeNeedsStaticDns: jest.fn().mockReturnValue(false),
  runtimeUsesComposeAgent: jest.fn().mockReturnValue(true),
}));

import * as topology from './topology';

const baseConfig: WrapperConfig = {
  allowedDomains: ['github.com'],
  agentCommand: 'echo "hello"',
  logLevel: 'info',
  keepContainers: false,
  workDir: '/tmp/awf-test',
  imageRegistry: 'registry',
  imageTag: 'latest',
  buildLocal: false,
};

const enclaveConfig: WrapperConfig = {
  ...baseConfig,
  networkIsolation: true,
  topologyAttach: ['awmg-mcpg'],
  enclaves: normalizeEnclavesConfig([
    { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
  ]),
};

const createLogger = () => ({
  info: jest.fn(),
  success: jest.fn(),
  warn: jest.fn(),
});

type WorkflowDependencies = Parameters<typeof runMainWorkflow>[1];
type WorkflowOptions = Parameters<typeof runMainWorkflow>[2];

const createWorkflowDependencies = (
  overrides: Partial<WorkflowDependencies> = {}
): WorkflowDependencies => ({
  ensureFirewallNetwork: jest.fn().mockResolvedValue({
    squidIp: '172.30.0.10',
    agentIp: '172.30.0.20',
    proxyIp: '172.30.0.30',
    subnet: '172.30.0.0/24',
  }),
  setupHostIptables: jest.fn().mockResolvedValue(undefined),
  writeConfigs: jest.fn().mockResolvedValue(undefined),
  startContainers: jest.fn().mockResolvedValue(undefined),
  runAgentCommand: jest.fn().mockResolvedValue({ exitCode: 0 }),
  ...overrides,
});

const createWorkflowOptions = (
  overrides: Partial<WorkflowOptions> = {}
): WorkflowOptions => ({
  logger: createLogger(),
  performCleanup: jest.fn().mockResolvedValue(undefined),
  ...overrides,
});

const createOrderedWorkflowDependencies = (
  callOrder: string[],
  runAgentExitCode = 0,
  overrides: Partial<WorkflowDependencies> = {}
): WorkflowDependencies => createWorkflowDependencies({
  ensureFirewallNetwork: jest.fn().mockImplementation(async () => {
    callOrder.push('ensureFirewallNetwork');
    return {
      squidIp: '172.30.0.10',
      agentIp: '172.30.0.20',
      proxyIp: '172.30.0.30',
      subnet: '172.30.0.0/24',
    };
  }),
  setupHostIptables: jest.fn().mockImplementation(async () => {
    callOrder.push('setupHostIptables');
  }),
  writeConfigs: jest.fn().mockImplementation(async () => {
    callOrder.push('writeConfigs');
  }),
  startContainers: jest.fn().mockImplementation(async () => {
    callOrder.push('startContainers');
  }),
  runAgentCommand: jest.fn().mockImplementation(async () => {
    callOrder.push('runAgentCommand');
    return { exitCode: runAgentExitCode };
  }),
  ...overrides,
});

const createOrderedWorkflowOptions = (
  callOrder: string[],
  overrides: Partial<WorkflowOptions> = {}
): WorkflowOptions => ({
  logger: createLogger(),
  performCleanup: jest.fn().mockImplementation(async () => {
    callOrder.push('performCleanup');
  }),
  ...overrides,
});

const runWorkflowWithDefaults = async (
  config: WrapperConfig = baseConfig,
  dependencyOverrides: Partial<WorkflowDependencies> = {},
  optionOverrides: Partial<WorkflowOptions> = {}
) => {
  const dependencies = createWorkflowDependencies(dependencyOverrides);
  const options = createWorkflowOptions(optionOverrides);
  const exitCode = await runMainWorkflow(config, dependencies, options);

  return { dependencies, options, exitCode };
};

describe('runMainWorkflow', () => {
  it('does not start containers or clear prior outcomes when session collection cannot obtain its lock', async () => {
    jest.mocked(beginSessionArtifact).mockReturnValueOnce(false);
    const dependencies = createWorkflowDependencies();
    const beginOwnedSession = jest.fn();
    const options = createWorkflowOptions({
      runtimeOutcome: {
        invocationId: 'inv-lock-fail',
        clearPrior: jest.fn(),
        beginOwnedSession,
        endOwnedSession: jest.fn(),
        finalize: jest.fn(),
      },
    });
    await expect(runMainWorkflow(baseConfig, dependencies, options))
      .rejects.toThrow('proxy log directory is already in use or unavailable');
    expect(beginOwnedSession).not.toHaveBeenCalled();
    expect(dependencies.startContainers).not.toHaveBeenCalled();
  });

  it('clears prior outcomes only after session collection acquires its lock and before starting containers', async () => {
    const order: string[] = [];
    jest.mocked(beginSessionArtifact).mockImplementationOnce(() => {
      order.push('beginSessionArtifact');
      return true;
    });
    const dependencies = createOrderedWorkflowDependencies(order);
    const options = createOrderedWorkflowOptions(order);
    options.runtimeOutcome = {
      invocationId: 'inv-lock-ok',
      clearPrior: jest.fn(),
      beginOwnedSession: jest.fn(() => { order.push('beginOwnedSession'); }),
      endOwnedSession: jest.fn(),
      finalize: jest.fn(),
    };
    await runMainWorkflow(baseConfig, dependencies, options);
    expect(order.indexOf('beginSessionArtifact')).toBeLessThan(order.indexOf('beginOwnedSession'));
    expect(order.indexOf('beginOwnedSession')).toBeLessThan(order.indexOf('startContainers'));
  });
  it('verifies private socket isolation after startup and before probing or releasing the harness', async () => {
    const order: string[] = [];
    const release = jest.fn(async () => { order.push('privateSocketVerification'); });
    jest.mocked(preparePrivateHostSocketIsolation).mockReturnValueOnce(release);
    const dependencies = createOrderedWorkflowDependencies(order, 0, {
      releaseHarness: jest.fn(async () => { order.push('releaseHarness'); }),
    });
    await runMainWorkflow(baseConfig, dependencies, createOrderedWorkflowOptions(order));
    expect(order.indexOf('startContainers')).toBeLessThan(order.indexOf('privateSocketVerification'));
    expect(order.indexOf('privateSocketVerification')).toBeLessThan(order.indexOf('releaseHarness'));
    expect(order.indexOf('releaseHarness')).toBeLessThan(order.indexOf('runAgentCommand'));
  });

  it('never releases or runs the agent when final private socket verification fails', async () => {
    jest.mocked(preparePrivateHostSocketIsolation).mockReturnValueOnce(async () => {
      throw new Error('unsafe private socket mount');
    });

    const dependencies = createWorkflowDependencies({ releaseHarness: jest.fn() });
    await expect(runMainWorkflow(baseConfig, dependencies, createWorkflowOptions())).rejects.toThrow('unsafe private socket');
    expect(dependencies.releaseHarness).not.toHaveBeenCalled();
    expect(dependencies.runAgentCommand).not.toHaveBeenCalled();
  });

  it('collects the early setup exit via the normal command log path without releasing the harness', async () => {
    jest.mocked(preparePrivateHostSocketIsolation).mockReturnValueOnce(async () => 'setup-exited');
    const dependencies = createWorkflowDependencies({
      releaseHarness: jest.fn(),
      runAgentCommand: jest.fn().mockResolvedValue({ exitCode: 127, blockedDomains: [] }),
    });
    await expect(runMainWorkflow(baseConfig, dependencies, createWorkflowOptions())).resolves.toBe(127);
    expect(dependencies.releaseHarness).not.toHaveBeenCalled();
    expect(dependencies.runAgentCommand).toHaveBeenCalledTimes(1);
  });

  it.each([
    [undefined, 'gvisor'],
    [undefined, 'cloud-hypervisor'],
    ['gvisor', 'docker'],
    ['cloud-hypervisor', 'docker'],
    ['nvx', 'docker'],
  ] as const)('rejects primary %s / enclave %s before staging or infrastructure', async (primary, enclave) => {
    const dependencies = createWorkflowDependencies({ prepareEnclaves: jest.fn() });
    const config = {
      ...enclaveConfig,
      containerRuntime: primary,
      enclaves: normalizeEnclavesConfig([
        { script: {}, runtime: enclave, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
      ]),
    };
    await expect(runMainWorkflow(config, dependencies, createWorkflowOptions()))
      .rejects.toThrow(/one sandbox backend is required per run/);
    expect(dependencies.prepareEnclaves).not.toHaveBeenCalled();
    expect(dependencies.ensureFirewallNetwork).not.toHaveBeenCalled();
    expect(dependencies.writeConfigs).not.toHaveBeenCalled();
    expect(dependencies.startContainers).not.toHaveBeenCalled();
    expect(dependencies.runAgentCommand).not.toHaveBeenCalled();
  });

  it('keeps Cloud Hypervisor primary-with-enclave execution gated after inheritance', async () => {
    const dependencies = createWorkflowDependencies({ prepareEnclaves: jest.fn() });
    const config = {
      ...enclaveConfig,
      containerRuntime: 'cloud-hypervisor',
      enclaves: normalizeEnclavesConfig([
        { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
      ], { primaryRuntime: 'cloud-hypervisor' }),
    };
    await expect(runMainWorkflow(config, dependencies, createWorkflowOptions()))
      .rejects.toThrow(/primary-agent cloud-hypervisor/);
    expect(dependencies.prepareEnclaves).not.toHaveBeenCalled();
    expect(dependencies.startContainers).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    // Default: topology peer lookup returns an empty map so onNetworkReady's
    // static-DNS pre-registration runs without throwing in tests that don't
    // configure specific peers.
    (topology.getTopologyContainerIps as jest.Mock).mockResolvedValue(new Map());
  });

  it('rejects invalid enclave configuration before staging or startup', async () => {
    const prepareEnclaves = jest.fn();
    const dependencies = createWorkflowDependencies({ prepareEnclaves });
    const config: WrapperConfig = {
      ...baseConfig,
      enclaves: {
        enabled: true,
        privateRepos: [
          { repo: 'octo/private', sensitivity: 'internal' },
          { repo: 'Octo/Private', sensitivity: 'internal' },
        ],
        executors: {
          script: {
            enabled: true,
            runtime: 'docker',
            network: 'none',
            interpreter: 'python3',
            timeout: 30,
            memoryLimit: '512m',
            cpuLimit: '1',
            pidsLimit: 128,
            tmpfsLimit: '64m',
            maxOutputBytes: 8192,
            maxScriptBytes: 65536,
            maxInvocations: 32,
          },
          agent: {
            enabled: false,
            runtime: 'docker',
            network: 'api-proxy-only',
            engine: 'copilot',
            profile: 'openai',
            model: '',
            timeout: 120,
            memoryLimit: '512m',
            cpuLimit: '1',
            pidsLimit: 128,
            tmpfsLimit: '64m',
            maxOutputBytes: 8192,
            maxTaskBytes: 4096,
            maxInvocations: 8,
            repos: [],
          },
        },
      },
    };

    await expect(runMainWorkflow(config, dependencies, createWorkflowOptions()))
      .rejects.toThrow(/Invalid enclave configuration.*duplicate entry/s);
    expect(prepareEnclaves).not.toHaveBeenCalled();
    expect(dependencies.ensureFirewallNetwork).not.toHaveBeenCalled();
    expect(dependencies.writeConfigs).not.toHaveBeenCalled();
    expect(dependencies.startContainers).not.toHaveBeenCalled();
  });

  it('executes workflow steps in order and logs success for zero exit code', async () => {
    const callOrder: string[] = [];
    const dependencies = createOrderedWorkflowDependencies(callOrder);
    const { logger, performCleanup } = createOrderedWorkflowOptions(callOrder);

    const exitCode = await runMainWorkflow(baseConfig, dependencies, {
      logger,
      performCleanup,
    });

    expect(callOrder).toEqual([
      'ensureFirewallNetwork',
      'setupHostIptables',
      'writeConfigs',
      'startContainers',
      'runAgentCommand',
      'performCleanup',
    ]);
    expect(exitCode).toBe(0);
    expect(logger.success).toHaveBeenCalledWith('Command completed successfully');
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('stages routing before config generation and waits for selection before agent startup', async () => {
    const callOrder: string[] = [];
    const routingState = {
      root: '/tmp/awf-test-routing',
      inputDir: '/tmp/awf-test-routing/input',
      outputDir: '/tmp/awf-test-routing/output',
      inputFile: '/tmp/awf-test-routing/input/conversation.json',
      containerInputFile: '/run/awf-routing/input/conversation.json',
      containerOutputDir: '/run/awf-routing/output',
    };
    const config: WrapperConfig = {
      ...baseConfig,
      enableApiProxy: true,
      experimentalModelRouting: true,
      modelRouting: {
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/host/conversation.json' },
      },
    };
    const dependencies = createOrderedWorkflowDependencies(callOrder, 0, {
      prepareRouting: jest.fn().mockImplementation(async () => {
        callOrder.push('prepareRouting');
        return routingState;
      }),
      startContainers: jest.fn().mockImplementation(async (
        _workDir,
        _allowedDomains,
        _proxyLogsDir,
        _skipPull,
        _onNetworkReady,
        onInfrastructureReady,
      ) => {
        callOrder.push('startContainers');
        await onInfrastructureReady?.();
      }),
      waitForRoutingSelection: jest.fn().mockImplementation(async () => {
        callOrder.push('waitForRoutingSelection');
      }),
      verifyRoutingCompletion: jest.fn().mockImplementation(async () => {
        callOrder.push('verifyRoutingCompletion');
      }),
      cleanupRouting: jest.fn().mockImplementation(async () => {
        callOrder.push('cleanupRouting');
      }),
    });
    const { logger, performCleanup } = createOrderedWorkflowOptions(callOrder);

    const exitCode = await runMainWorkflow(config, dependencies, { logger, performCleanup });

    expect(exitCode).toBe(0);
    expect(callOrder).toEqual([
      'prepareRouting',
      'ensureFirewallNetwork',
      'setupHostIptables',
      'writeConfigs',
      'startContainers',
      'waitForRoutingSelection',
      'runAgentCommand',
      'performCleanup',
      'verifyRoutingCompletion',
      'cleanupRouting',
    ]);
    expect(dependencies.waitForRoutingSelection).toHaveBeenCalledWith(routingState);
    expect(dependencies.verifyRoutingCompletion).toHaveBeenCalledWith(routingState);
  });

  it('does not run routing hooks without both the gate and a routing request', async () => {
    const config: WrapperConfig = {
      ...baseConfig,
      modelRouting: {
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/host/conversation.json' },
      },
    };
    const dependencies = createWorkflowDependencies({
      prepareRouting: jest.fn(),
      waitForRoutingSelection: jest.fn(),
      verifyRoutingCompletion: jest.fn(),
      cleanupRouting: jest.fn(),
    });
    for (const optIn of [undefined, false, true]) {
      config.experimentalModelRouting = optIn;
      if (optIn === true) delete config.modelRouting;
      expect(await runMainWorkflow(config, dependencies, createWorkflowOptions())).toBe(0);
    }
    expect(dependencies.prepareRouting).not.toHaveBeenCalled();
    expect(dependencies.waitForRoutingSelection).not.toHaveBeenCalled();
    expect(dependencies.verifyRoutingCompletion).not.toHaveBeenCalled();
    expect(dependencies.cleanupRouting).not.toHaveBeenCalled();
  });

  it('skips host network setup and iptables in network-isolation mode', async () => {
    const callOrder: string[] = [];
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockImplementation(async () => {
        callOrder.push('ensureFirewallNetwork');
        return { squidIp: '172.30.0.10' };
      }),
      setupHostIptables: jest.fn().mockImplementation(async () => {
        callOrder.push('setupHostIptables');
      }),
      writeConfigs: jest.fn().mockImplementation(async () => {
        callOrder.push('writeConfigs');
      }),
      startContainers: jest.fn().mockImplementation(async () => {
        callOrder.push('startContainers');
      }),
      runAgentCommand: jest.fn().mockImplementation(async () => {
        callOrder.push('runAgentCommand');
        return { exitCode: 0 };
      }),
    };
    const performCleanup = jest.fn();
    const logger = createLogger();
    const onHostIptablesSetup = jest.fn();

    const exitCode = await runMainWorkflow(
      { ...baseConfig, networkIsolation: true },
      dependencies,
      { logger, performCleanup, onHostIptablesSetup },
    );

    expect(dependencies.ensureFirewallNetwork).not.toHaveBeenCalled();
    expect(dependencies.setupHostIptables).not.toHaveBeenCalled();
    expect(onHostIptablesSetup).not.toHaveBeenCalled();
    expect(callOrder).toEqual([
      'writeConfigs',
      'startContainers',
      'runAgentCommand',
    ]);
    expect(exitCode).toBe(0);
  });

  it('runs the topology preflight before containers in network-isolation mode', async () => {
    const callOrder: string[] = [];
    const assertTopologySupported = jest.fn().mockImplementation(async () => {
      callOrder.push('assertTopologySupported');
    });
    const dependencies = createWorkflowDependencies({
      assertTopologySupported,
      writeConfigs: jest.fn().mockImplementation(async () => {
        callOrder.push('writeConfigs');
      }),
      startContainers: jest.fn().mockImplementation(async () => {
        callOrder.push('startContainers');
      }),
    });

    const exitCode = await runMainWorkflow(
      { ...baseConfig, networkIsolation: true },
      dependencies,
      createWorkflowOptions(),
    );

    expect(assertTopologySupported).toHaveBeenCalledTimes(1);
    expect(callOrder).toEqual(['assertTopologySupported', 'writeConfigs', 'startContainers']);
    expect(exitCode).toBe(0);
  });

  it('does not run the topology preflight when network-isolation is off', async () => {
    const assertTopologySupported = jest.fn().mockResolvedValue(undefined);
    const { exitCode } = await runWorkflowWithDefaults(baseConfig, { assertTopologySupported });

    expect(assertTopologySupported).not.toHaveBeenCalled();
    expect(exitCode).toBe(0);
  });

  it('connects topology-attach containers via onNetworkReady callback during startup', async () => {
    const callOrder: string[] = [];
    const connectTopologyContainers = jest.fn().mockImplementation(async () => {
      callOrder.push('connectTopologyContainers');
    });
    const dependencies = createWorkflowDependencies({
      connectTopologyContainers,
      startContainers: jest.fn().mockImplementation(async (_workDir: string, _allowedDomains: string[], _proxyLogsDir?: string, _skipPull?: boolean, onNetworkReady?: () => Promise<void>) => {
        callOrder.push('startContainers');
        // Simulate the phased startup: startContainers invokes the hook
        // between squid-proxy creation and the full health-gated bring-up.
        if (onNetworkReady) await onNetworkReady();
      }),
      runAgentCommand: jest.fn().mockImplementation(async () => {
        callOrder.push('runAgentCommand');
        return { exitCode: 0 };
      }),
    });

    const exitCode = await runMainWorkflow(
      { ...baseConfig, networkIsolation: true, topologyAttach: ['mcp-gateway', 'difc-proxy'] },
      dependencies,
      createWorkflowOptions(),
    );

    expect(connectTopologyContainers).toHaveBeenCalledWith('awf-net', ['mcp-gateway', 'difc-proxy']);
    // connectTopologyContainers runs INSIDE startContainers (via the callback),
    // so the observable call order is the same as before, but the mechanism now
    // ensures peers are attached before the cli-proxy liveness probe fires.
    expect(callOrder).toEqual(['startContainers', 'connectTopologyContainers', 'runAgentCommand']);
    expect(exitCode).toBe(0);
  });

  it('passes an onNetworkReady callback to startContainers only when topology peers are configured', async () => {
    // With topology-attach peers, startContainers must receive the callback.
    const startContainersWithPeers = jest.fn().mockResolvedValue(undefined);
    await runMainWorkflow(
      { ...baseConfig, networkIsolation: true, topologyAttach: ['mcp-gateway'] },
      createWorkflowDependencies({ startContainers: startContainersWithPeers, connectTopologyContainers: jest.fn() }),
      createWorkflowOptions(),
    );
    expect(startContainersWithPeers.mock.calls[0][4]).toBeInstanceOf(Function);

    // Without topology-attach peers, onNetworkReady must be undefined.
    const startContainersNoPeers = jest.fn().mockResolvedValue(undefined);
    await runMainWorkflow(
      { ...baseConfig, networkIsolation: true, topologyAttach: [] },
      createWorkflowDependencies({ startContainers: startContainersNoPeers }),
      createWorkflowOptions(),
    );
    expect(startContainersNoPeers.mock.calls[0][4]).toBeUndefined();
  });

  it('does not connect topology containers when topologyAttach is empty', async () => {
    const connectTopologyContainers = jest.fn().mockResolvedValue(undefined);
    const exitCode = await runMainWorkflow(
      { ...baseConfig, networkIsolation: true, topologyAttach: [] },
      createWorkflowDependencies({ connectTopologyContainers }),
      createWorkflowOptions(),
    );

    expect(connectTopologyContainers).not.toHaveBeenCalled();
    expect(exitCode).toBe(0);
  });

  it('does not connect topology containers when network-isolation is off', async () => {
    const connectTopologyContainers = jest.fn().mockResolvedValue(undefined);
    const { exitCode } = await runWorkflowWithDefaults(
      { ...baseConfig, topologyAttach: ['mcp-gateway'] },
      { connectTopologyContainers },
    );

    expect(connectTopologyContainers).not.toHaveBeenCalled();
    expect(exitCode).toBe(0);
  });

  it('proves the enclave server through mcpg before primary-agent startup', async () => {
    const order: string[] = [];
    const prepareEnclaves = jest.fn().mockImplementation(async () => order.push('stage'));
    const connectEnclaveGateway = jest.fn().mockImplementation(async () => order.push('connect'));
    const assertEnclaveGatewayReady = jest.fn().mockImplementation(async () => order.push('ready'));
    const startContainers = jest.fn().mockImplementation(
      async (
        _workDir: string,
        _allowedDomains: string[],
        _proxyLogsDir?: string,
        _skipPull?: boolean,
        _onNetworkReady?: () => Promise<void>,
        onInfrastructureReady?: () => Promise<void>,
      ) => {
        order.push('infrastructure');
        await onInfrastructureReady?.();
        expect(getEnclaveStartupProgress(enclaveConfig)?.startupChecks?.ready).toBe(true);
        order.push('agent-started');
      },
    );
    const runAgentCommand = jest.fn().mockImplementation(async () => {
      order.push('agent-run');
      return { exitCode: 0 };
    });

    await runMainWorkflow(enclaveConfig, createWorkflowDependencies({
      prepareEnclaves,
      connectEnclaveGateway,
      assertEnclaveGatewayReady,
      startContainers,
      runAgentCommand,
    }), createWorkflowOptions());

    expect(order).toEqual([
      'stage',
      'infrastructure',
      'connect',
      'ready',
      'agent-started',
      'agent-run',
    ]);
    expect(getEnclaveStartupProgress(enclaveConfig)?.startupChecks?.checks).toMatchObject({
      'startup/configuration': ['passed', 'none'],
      'startup/enclave-preparation': ['passed', 'none'],
      'startup/network-enforcement': ['passed', 'none'],
      'startup/compose-configuration': ['passed', 'none'],
      'startup/infrastructure': ['passed', 'none'],
      'startup/gateway-attachment': ['passed', 'none'],
      'startup/gateway-ready': ['passed', 'none'],
      'startup/github-ready': ['not-required', 'none'],
      'startup/readiness': ['passed', 'none'],
    });
  });

  it('cannot consider a new enclave startup ready when the infrastructure readiness callback was not executed', async () => {
    const runAgentCommand = jest.fn();
    const config = { ...enclaveConfig };
    await expect(runMainWorkflow(config, createWorkflowDependencies({
      prepareEnclaves: jest.fn().mockResolvedValue(undefined),
      connectEnclaveGateway: jest.fn().mockResolvedValue(undefined),
      assertEnclaveGatewayReady: jest.fn().mockResolvedValue(undefined),
      runAgentCommand,
    }), createWorkflowOptions())).rejects.toThrow(/incomplete required checks/);
    expect(runAgentCommand).not.toHaveBeenCalled();
    expect(getEnclaveStartupProgress(config)?.startupChecks).toMatchObject({
      ready: false, checks: {
        'startup/infrastructure': ['attempted', 'none'],
        'startup/gateway-ready': ['not-attempted', 'none'],
      },
    });
  });

  it('aborts before primary-agent startup when gateway readiness fails', async () => {
    const runAgentCommand = jest.fn();
    const startContainers = jest.fn().mockImplementation(
      async (
        _workDir: string,
        _allowedDomains: string[],
        _proxyLogsDir?: string,
        _skipPull?: boolean,
        _onNetworkReady?: () => Promise<void>,
        onInfrastructureReady?: () => Promise<void>,
      ) => {
        await onInfrastructureReady?.();
        throw new Error('agent must not be started');
      },
    );
    await expect(runMainWorkflow(enclaveConfig, createWorkflowDependencies({
      prepareEnclaves: jest.fn(),
      connectEnclaveGateway: jest.fn(),
      assertEnclaveGatewayReady: jest.fn().mockRejectedValue(new Error('tool mismatch')),
      startContainers,
      runAgentCommand,
    }), createWorkflowOptions())).rejects.toThrow(/tool mismatch/);
    expect(runAgentCommand).not.toHaveBeenCalled();
    expect(getEnclaveStartupProgress(enclaveConfig)?.startupChecks?.checks['startup/infrastructure'])
      .toEqual(['passed', 'none']);
  });

  it('preserves phased startup and progress ordering with dynamic enclaves and model routing', async () => {
    const order: string[] = [];
    const stages: string[] = [];
    const config: WrapperConfig = {
      ...enclaveConfig,
      enableApiProxy: true,
      copilotGithubToken: 'test-token',
      experimentalModelRouting: true,
      modelRouting: {
        objective: { goal: 'cost', mode: 'balanced' },
        task: { conversationFile: '/host/conversation.json' },
      },
      enclaves: normalizeEnclavesConfig([{
        agent: { model: 'trusted-model' },
        dynamic: typedDynamicEnclavePolicyFixture(),
      }]),
    };
    initializeEnclaveStartupProgress(config, ({ stage }) => {
      if (stages[stages.length - 1] !== stage) stages.push(stage);
    });
    const dependencies = createOrderedWorkflowDependencies(order, 0, {
      prepareEnclaves: jest.fn(async () => { order.push('prepareEnclaves'); }),
      prepareRouting: jest.fn(async () => { order.push('prepareRouting'); return undefined; }),
      connectTopologyContainers: jest.fn(async () => { order.push('topology-attach'); }),
      startContainers: jest.fn(async (
        _workDir, _domains, _logs, _skipPull, onNetworkReady, onInfrastructureReady,
      ) => {
        order.push('startContainers');
        await onNetworkReady?.();
        await onInfrastructureReady?.();
        expect(getEnclaveStartupProgress(config)?.startupChecks?.ready).toBe(true);
        order.push('agent-started');
      }),
      connectEnclaveGateway: jest.fn(async () => { order.push('gateway-attach'); }),
      connectEnclaveGithubGateway: jest.fn(async () => { order.push('github-attach'); }),
      assertEnclaveGithubGatewayReady: jest.fn(async () => { order.push('github-ready'); }),
      assertEnclaveGatewayReady: jest.fn(async () => { order.push('gateway-ready'); }),
      startEnclaveDynamicDelegation: jest.fn(async () => { order.push('delegation'); }),
      waitForRoutingSelection: jest.fn(async () => { order.push('routing-selection'); }),
      releaseHarness: jest.fn(async () => { order.push('releaseHarness'); }),
      verifyRoutingCompletion: jest.fn(async () => { order.push('routing-completion'); }),
      cleanupRouting: jest.fn(async () => { order.push('routing-cleanup'); }),
    });

    await expect(runMainWorkflow(config, dependencies, createOrderedWorkflowOptions(order)))
      .resolves.toBe(0);
    expect(order).toEqual([
      'prepareEnclaves', 'prepareRouting', 'writeConfigs', 'startContainers',
      'topology-attach', 'gateway-attach', 'github-attach', 'github-ready',
      'gateway-ready', 'delegation', 'routing-selection', 'agent-started',
      'releaseHarness', 'runAgentCommand', 'performCleanup', 'routing-completion', 'routing-cleanup',
    ]);
    expect(stages).toEqual([
      'host-bootstrap', 'configuration', 'enclave-preflight', 'host-network',
      'compose-config', 'containers', 'gateway-attach', 'github-readiness', 'delegation', 'primary-agent',
    ]);
  });

  it.each([
    ['assertEnclaveGithubGatewayReady', 'github-ready'],
    ['assertEnclaveGatewayReady', 'gateway-ready'],
    ['startEnclaveDynamicDelegation', 'delegation'],
  ] as const)('retains passed infrastructure and collects diagnostics when %s fails', async (dependency, check) => {
    const failure = new Error('readiness failed');
    const order: string[] = [];
    const config: WrapperConfig = {
      ...enclaveConfig,
      enableApiProxy: true,
      copilotGithubToken: 'test-token',
      diagnosticLogs: true,
      enclaves: normalizeEnclavesConfig([{
        agent: { model: 'trusted-model' },
        dynamic: typedDynamicEnclavePolicyFixture(),
      }]),
    };
    const dependencies = createWorkflowDependencies({
      prepareEnclaves: jest.fn(),
      startContainers: jest.fn(async (
        _workDir, _domains, _logs, _skipPull, _onNetworkReady, onInfrastructureReady,
      ) => onInfrastructureReady?.()),
      connectEnclaveGateway: jest.fn(),
      connectEnclaveGithubGateway: jest.fn(),
      assertEnclaveGithubGatewayReady: jest.fn(),
      assertEnclaveGatewayReady: jest.fn(),
      startEnclaveDynamicDelegation: jest.fn(),
      collectDiagnosticLogs: jest.fn(async () => { order.push('diagnostics'); }),
      [dependency]: jest.fn().mockRejectedValueOnce(failure),
    });
    const options = createWorkflowOptions({
      onContainersStarted: jest.fn(() => { order.push('containers-created'); }),
    });

    await expect(runMainWorkflow(config, dependencies, options)).rejects.toBe(failure);
    expect(order).toEqual(['containers-created', 'diagnostics']);
    expect(options.onContainersStarted).toHaveBeenCalledTimes(1);
    expect(options.performCleanup).not.toHaveBeenCalled();
    expect(dependencies.runAgentCommand).not.toHaveBeenCalled();
    expect(getEnclaveStartupProgress(config)?.startupChecks).toMatchObject({
      ready: false,
      checks: {
        'startup/infrastructure': ['passed', 'none'],
        [`startup/${check}`]: ['failed', 'unknown'],
        'startup/readiness': ['not-attempted', 'none'],
      },
    });
  });

  it('passes agentTimeout to runAgentCommand', async () => {
    jest.mocked(ensureAgentRuntimeStartMarker).mockClear();
    const configWithTimeout: WrapperConfig = {
      ...baseConfig,
      agentTimeout: 30,
    };
    const { dependencies } = await runWorkflowWithDefaults(configWithTimeout);

    expect(dependencies.runAgentCommand).toHaveBeenCalledWith(
      configWithTimeout.workDir,
      configWithTimeout.allowedDomains,
      undefined,
      30
    );
    expect(ensureAgentRuntimeStartMarker).not.toHaveBeenCalled();
  });

  it('retains the host execution-handoff advisory start for non-Compose runtimes', async () => {
    jest.mocked(runtimeUsesComposeAgent).mockReturnValue(false);
    jest.mocked(ensureAgentRuntimeStartMarker).mockClear();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const config = { ...baseConfig, containerRuntime: 'sbx', timeoutSteeringDeadlineMs: 1_700_001_000_000, dockerHostPathPrefix: '/tmp' };
      const { dependencies } = await runWorkflowWithDefaults(config);
      expect(ensureAgentRuntimeStartMarker).toHaveBeenCalledWith(config.workDir, undefined, 1_700_000_000_000, '/tmp');
      expect(jest.mocked(ensureAgentRuntimeStartMarker).mock.invocationCallOrder[0])
        .toBeLessThan(jest.mocked(dependencies.runAgentCommand).mock.invocationCallOrder[0]);
    } finally {
      nowSpy.mockRestore();
      jest.mocked(runtimeUsesComposeAgent).mockReturnValue(true);
    }
  });

  it('publishes an advisory-only start when there is no hard timeout', async () => {
    jest.mocked(ensureAgentRuntimeStartMarker).mockClear();
    const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    try {
      const config = { ...baseConfig, timeoutSteeringDeadlineMs: 1_700_001_000_000 };
      await runWorkflowWithDefaults(config);
      expect(ensureAgentRuntimeStartMarker).toHaveBeenCalledWith(config.workDir, undefined, 1_700_000_000_000, undefined);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('passes undefined agentTimeout when not set', async () => {
    const { dependencies } = await runWorkflowWithDefaults();

    expect(dependencies.runAgentCommand).toHaveBeenCalledWith(
      baseConfig.workDir,
      baseConfig.allowedDomains,
      undefined,
      undefined
    );
  });

  it('passes hostAccess config when enableHostAccess is true', async () => {
    const configWithHostAccess: WrapperConfig = {
      ...baseConfig,
      enableHostAccess: true,
      allowHostPorts: '3000,8080',
    };
    const { dependencies } = await runWorkflowWithDefaults(configWithHostAccess, {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10', proxyIp: '172.30.0.30' }),
    });

    const expectedHostAccess: HostAccessConfig = { enabled: true, allowHostPorts: '3000,8080' };
    expect(dependencies.setupHostIptables).toHaveBeenCalledWith(
      '172.30.0.10', 3128, ['8.8.8.8', '8.8.4.4'], undefined, undefined, expectedHostAccess, undefined, '172.30.0.1'
    );
  });

  it('passes allowHostServicePorts in hostAccess config when set', async () => {
    const configWithServicePorts: WrapperConfig = {
      ...baseConfig,
      enableHostAccess: true,
      allowHostPorts: '3000',
      allowHostServicePorts: '5432,6379',
    };
    const { dependencies } = await runWorkflowWithDefaults(configWithServicePorts, {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10', proxyIp: '172.30.0.30' }),
    });

    const expectedHostAccess: HostAccessConfig = {
      enabled: true,
      allowHostPorts: '3000',
      allowHostServicePorts: '5432,6379',
    };
    expect(dependencies.setupHostIptables).toHaveBeenCalledWith(
      '172.30.0.10', 3128, ['8.8.8.8', '8.8.4.4'], undefined, undefined, expectedHostAccess, undefined, '172.30.0.1'
    );
  });

  it('passes undefined hostAccess when enableHostAccess is not set', async () => {
    const { dependencies } = await runWorkflowWithDefaults(baseConfig, {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10', proxyIp: '172.30.0.30' }),
    });

    expect(dependencies.setupHostIptables).toHaveBeenCalledWith(
      '172.30.0.10', 3128, ['8.8.8.8', '8.8.4.4'], undefined, undefined, undefined, undefined, '172.30.0.1'
    );
  });

  it('logs warning with exit code when command fails', async () => {
    const callOrder: string[] = [];
    const dependencies = createOrderedWorkflowDependencies(callOrder, 42);
    const { logger, performCleanup } = createOrderedWorkflowOptions(callOrder);

    const exitCode = await runMainWorkflow(baseConfig, dependencies, {
      logger,
      performCleanup,
    });

    expect(exitCode).toBe(42);
    expect(callOrder).toEqual([
      'ensureFirewallNetwork',
      'setupHostIptables',
      'writeConfigs',
      'startContainers',
      'runAgentCommand',
      'performCleanup',
    ]);
    expect(logger.warn).toHaveBeenCalledWith('Command completed with exit code: 42');
    expect(logger.success).not.toHaveBeenCalled();
  });

  it('calls collectDiagnosticLogs before cleanup on non-zero exit when diagnosticLogs is enabled', async () => {
    const callOrder: string[] = [];
    const configWithDiagnostics: WrapperConfig = {
      ...baseConfig,
      diagnosticLogs: true,
    };
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10' }),
      setupHostIptables: jest.fn().mockResolvedValue(undefined),
      writeConfigs: jest.fn().mockResolvedValue(undefined),
      startContainers: jest.fn().mockResolvedValue(undefined),
      runAgentCommand: jest.fn().mockImplementation(async () => {
        callOrder.push('runAgentCommand');
        return { exitCode: 1 };
      }),
      collectDiagnosticLogs: jest.fn().mockImplementation(async () => {
        callOrder.push('collectDiagnosticLogs');
      }),
    };
    const performCleanup = jest.fn().mockImplementation(async () => {
      callOrder.push('performCleanup');
    });
    const logger = createLogger();

    await runMainWorkflow(configWithDiagnostics, dependencies, { logger, performCleanup });

    expect(callOrder).toEqual(['runAgentCommand', 'collectDiagnosticLogs', 'performCleanup']);
    expect(dependencies.collectDiagnosticLogs).toHaveBeenCalledWith(configWithDiagnostics.workDir);
  });

  it('does not call collectDiagnosticLogs when diagnosticLogs is disabled', async () => {
    const collectDiagnosticLogs = jest.fn().mockResolvedValue(undefined);
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10' }),
      setupHostIptables: jest.fn().mockResolvedValue(undefined),
      writeConfigs: jest.fn().mockResolvedValue(undefined),
      startContainers: jest.fn().mockResolvedValue(undefined),
      runAgentCommand: jest.fn().mockResolvedValue({ exitCode: 1 }),
      collectDiagnosticLogs,
    };
    const logger = createLogger();

    await runMainWorkflow(baseConfig, dependencies, { logger, performCleanup: jest.fn() });

    expect(collectDiagnosticLogs).not.toHaveBeenCalled();
  });

  it('does not call collectDiagnosticLogs on zero exit even when diagnosticLogs is enabled', async () => {
    const collectDiagnosticLogs = jest.fn().mockResolvedValue(undefined);
    const configWithDiagnostics: WrapperConfig = {
      ...baseConfig,
      diagnosticLogs: true,
    };
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10' }),
      setupHostIptables: jest.fn().mockResolvedValue(undefined),
      writeConfigs: jest.fn().mockResolvedValue(undefined),
      startContainers: jest.fn().mockResolvedValue(undefined),
      runAgentCommand: jest.fn().mockResolvedValue({ exitCode: 0 }),
      collectDiagnosticLogs,
    };
    const logger = createLogger();

    await runMainWorkflow(configWithDiagnostics, dependencies, { logger, performCleanup: jest.fn() });

    expect(collectDiagnosticLogs).not.toHaveBeenCalled();
  });

  it('does not call collectDiagnosticLogs when dependency is not provided', async () => {
    const configWithDiagnostics: WrapperConfig = {
      ...baseConfig,
      diagnosticLogs: true,
    };
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10' }),
      setupHostIptables: jest.fn().mockResolvedValue(undefined),
      writeConfigs: jest.fn().mockResolvedValue(undefined),
      startContainers: jest.fn().mockResolvedValue(undefined),
      runAgentCommand: jest.fn().mockResolvedValue({ exitCode: 1 }),
      // collectDiagnosticLogs not provided
    };
    const logger = createLogger();

    await expect(runMainWorkflow(configWithDiagnostics, dependencies, { logger, performCleanup: jest.fn() })).resolves.toBe(1);
  });

  it('calls collectDiagnosticLogs on startContainers failure when diagnosticLogs is enabled', async () => {
    const startError = new Error('Squid container is unhealthy');
    const collectDiagnosticLogs = jest.fn().mockResolvedValue(undefined);
    const configWithDiagnostics: WrapperConfig = {
      ...baseConfig,
      diagnosticLogs: true,
    };
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10' }),
      setupHostIptables: jest.fn().mockResolvedValue(undefined),
      writeConfigs: jest.fn().mockResolvedValue(undefined),
      startContainers: jest.fn().mockRejectedValue(startError),
      runAgentCommand: jest.fn(),
      collectDiagnosticLogs,
    };
    const logger = createLogger();

    await expect(runMainWorkflow(configWithDiagnostics, dependencies, { logger, performCleanup: jest.fn() })).rejects.toBe(startError);

    expect(collectDiagnosticLogs).toHaveBeenCalledWith(configWithDiagnostics.workDir);
    expect(dependencies.runAgentCommand).not.toHaveBeenCalled();
  });

  it('does not call collectDiagnosticLogs on startContainers failure when diagnosticLogs is disabled', async () => {
    const startError = new Error('Squid container is unhealthy');
    const collectDiagnosticLogs = jest.fn().mockResolvedValue(undefined);
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10' }),
      setupHostIptables: jest.fn().mockResolvedValue(undefined),
      writeConfigs: jest.fn().mockResolvedValue(undefined),
      startContainers: jest.fn().mockRejectedValue(startError),
      runAgentCommand: jest.fn(),
      collectDiagnosticLogs,
    };
    const logger = createLogger();

    await expect(runMainWorkflow(baseConfig, dependencies, { logger, performCleanup: jest.fn() })).rejects.toBe(startError);

    expect(collectDiagnosticLogs).not.toHaveBeenCalled();
  });

  it('warns but continues when collectDiagnosticLogs throws during startContainers failure', async () => {
    const startError = new Error('docker compose failed');
    const diagError = new Error('disk full');
    const configWithDiagnostics: WrapperConfig = {
      ...baseConfig,
      diagnosticLogs: true,
    };
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10' }),
      setupHostIptables: jest.fn().mockResolvedValue(undefined),
      writeConfigs: jest.fn().mockResolvedValue(undefined),
      startContainers: jest.fn().mockRejectedValue(startError),
      runAgentCommand: jest.fn(),
      collectDiagnosticLogs: jest.fn().mockRejectedValue(diagError),
    };
    const logger = createLogger();

    await expect(runMainWorkflow(configWithDiagnostics, dependencies, { logger, performCleanup: jest.fn() })).rejects.toBe(startError);

    expect(logger.warn).toHaveBeenCalledWith('Failed to collect diagnostic logs; continuing with cleanup.', diagError);
  });

  it('warns but continues when collectDiagnosticLogs throws during post-run collection', async () => {
    const diagError = new Error('disk full');
    const configWithDiagnostics: WrapperConfig = {
      ...baseConfig,
      diagnosticLogs: true,
    };
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10' }),
      setupHostIptables: jest.fn().mockResolvedValue(undefined),
      writeConfigs: jest.fn().mockResolvedValue(undefined),
      startContainers: jest.fn().mockResolvedValue(undefined),
      runAgentCommand: jest.fn().mockResolvedValue({ exitCode: 1 }),
      collectDiagnosticLogs: jest.fn().mockRejectedValue(diagError),
    };
    const logger = createLogger();
    const performCleanup = jest.fn().mockResolvedValue(undefined);

    const exitCode = await runMainWorkflow(configWithDiagnostics, dependencies, { logger, performCleanup });

    expect(exitCode).toBe(1);
    expect(logger.warn).toHaveBeenCalledWith('Failed to collect diagnostic logs; continuing with cleanup.', diagError);
    expect(performCleanup).toHaveBeenCalled();
  });

  it('passes apiProxyIp when enableApiProxy is true', async () => {
    const configWithApiProxy: WrapperConfig = {
      ...baseConfig,
      enableApiProxy: true,
    };
    const { dependencies } = await runWorkflowWithDefaults(configWithApiProxy, {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10', proxyIp: '172.30.0.30', agentIp: '172.30.0.20', subnet: '172.30.0.0/24' }),
    });

    expect(dependencies.setupHostIptables).toHaveBeenCalledWith(
      '172.30.0.10', 3128, expect.any(Array), '172.30.0.30', undefined, undefined, undefined, '172.30.0.1'
    );
  });

  it('passes undefined apiProxyIp when enableApiProxy is false', async () => {
    const { dependencies } = await runWorkflowWithDefaults(baseConfig, {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10', proxyIp: '172.30.0.30', agentIp: '172.30.0.20', subnet: '172.30.0.0/24' }),
    });

    expect(dependencies.setupHostIptables).toHaveBeenCalledWith(
      '172.30.0.10', 3128, expect.any(Array), undefined, undefined, undefined, undefined, '172.30.0.1'
    );
  });

  it('passes dohProxyIp when dnsOverHttps is enabled', async () => {
    const configWithDoH: WrapperConfig = {
      ...baseConfig,
      dnsOverHttps: 'https://dns.google/dns-query',
    };
    const { dependencies } = await runWorkflowWithDefaults(configWithDoH, {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10', proxyIp: '172.30.0.30', agentIp: '172.30.0.20', subnet: '172.30.0.0/24' }),
    });

    expect(dependencies.setupHostIptables).toHaveBeenCalledWith(
      '172.30.0.10', 3128, expect.any(Array), undefined, '172.30.0.40', undefined, undefined, '172.30.0.1'
    );
  });

  it('passes undefined dohProxyIp when dnsOverHttps is not set', async () => {
    const { dependencies } = await runWorkflowWithDefaults();

    expect(dependencies.setupHostIptables).toHaveBeenCalledWith(
      '172.30.0.10', 3128, expect.any(Array), undefined, undefined, undefined, undefined, '172.30.0.1'
    );
  });

  it('passes cliProxyConfig when difcProxyHost is set', async () => {
    const configWithDifc: WrapperConfig = {
      ...baseConfig,
      difcProxyHost: 'proxy.corp.com:18443',
    };
    const { dependencies } = await runWorkflowWithDefaults(configWithDifc, {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10', proxyIp: '172.30.0.30', agentIp: '172.30.0.20', subnet: '172.30.0.0/24' }),
    });

    expect(dependencies.setupHostIptables).toHaveBeenCalledWith(
      '172.30.0.10', 3128, expect.any(Array), undefined, undefined, undefined,
      { ip: '172.30.0.50', difcProxyPort: 18443 }, '172.30.0.1'
    );
  });

  it('passes undefined cliProxyConfig when difcProxyHost is not set', async () => {
    const { dependencies } = await runWorkflowWithDefaults();

    expect(dependencies.setupHostIptables).toHaveBeenCalledWith(
      '172.30.0.10', 3128, expect.any(Array), undefined, undefined, undefined, undefined, '172.30.0.1'
    );
  });

  it('rethrows startContainers error after collecting diagnostics', async () => {
    const startError = new Error('docker compose failed');
    const configWithDiagnostics: WrapperConfig = {
      ...baseConfig,
      diagnosticLogs: true,
    };
    const performCleanup = jest.fn().mockResolvedValue(undefined);
    const dependencies = {
      ensureFirewallNetwork: jest.fn().mockResolvedValue({ squidIp: '172.30.0.10' }),
      setupHostIptables: jest.fn().mockResolvedValue(undefined),
      writeConfigs: jest.fn().mockResolvedValue(undefined),
      startContainers: jest.fn().mockRejectedValue(startError),
      runAgentCommand: jest.fn(),
      collectDiagnosticLogs: jest.fn().mockResolvedValue(undefined),
    };
    const logger = createLogger();

    await expect(runMainWorkflow(configWithDiagnostics, dependencies, { logger, performCleanup })).rejects.toBe(startError);
    // performCleanup should NOT be called — that is the caller's (cli.ts) responsibility
    expect(performCleanup).not.toHaveBeenCalled();
  });

  describe('onNetworkReady static DNS pre-registration', () => {
    const mockedGetTopologyContainerIps = topology.getTopologyContainerIps as jest.MockedFunction<typeof topology.getTopologyContainerIps>;
    const mockedPatchComposeWithTopologyHosts = topology.patchComposeWithTopologyHosts as jest.MockedFunction<typeof topology.patchComposeWithTopologyHosts>;

    beforeEach(() => {
      jest.clearAllMocks();
    });

    /**
     * Shared test harness: sets up mocks and runs a network-isolation workflow.
     * Each test only needs to declare the inputs and assertions unique to it.
     */
    const runNetworkIsolationWorkflow = async ({
      peerIps = new Map<string, string>(),
      configOverrides = {},
      connectTopologyContainers = jest.fn(),
    }: {
      peerIps?: Map<string, string>;
      configOverrides?: Partial<WrapperConfig>;
      connectTopologyContainers?: jest.Mock;
    } = {}) => {
      mockedGetTopologyContainerIps.mockResolvedValue(peerIps);
      mockedPatchComposeWithTopologyHosts.mockImplementation(() => {});

      const config: WrapperConfig = {
        ...baseConfig,
        networkIsolation: true,
        ...configOverrides,
      };

      const startContainers = jest.fn().mockImplementation(
        async (_workDir: string, _domains: string[], _logs?: string, _skip?: boolean, onNetworkReady?: () => Promise<void>) => {
          if (onNetworkReady) await onNetworkReady();
        },
      );

      await runMainWorkflow(
        config,
        createWorkflowDependencies({ startContainers, connectTopologyContainers }),
        createWorkflowOptions(),
      );
    };

    it('calls getTopologyContainerIps and patchComposeWithTopologyHosts under network isolation', async () => {
      const connectTopologyContainers = jest.fn().mockResolvedValue(undefined);
      await runNetworkIsolationWorkflow({
        peerIps: new Map([['mcp-gateway', '172.30.0.100']]),
        configOverrides: { topologyAttach: ['mcp-gateway'], containerRuntime: 'gvisor' },
        connectTopologyContainers,
      });

      expect(mockedGetTopologyContainerIps).toHaveBeenCalledWith('awf-net', ['mcp-gateway']);
      expect(mockedPatchComposeWithTopologyHosts).toHaveBeenCalledWith(
        baseConfig.workDir,
        expect.any(Map),
      );
      // squid-proxy is always added
      const patchCall = mockedPatchComposeWithTopologyHosts.mock.calls[0][1] as Map<string, string>;
      expect(patchCall.get('squid-proxy')).toBe('172.30.0.10');
    });

    it('adds api-proxy entry when enableApiProxy is true under network isolation', async () => {
      await runNetworkIsolationWorkflow({
        peerIps: new Map([['peer', '10.0.0.1']]),
        configOverrides: { topologyAttach: ['peer'], containerRuntime: 'gvisor', enableApiProxy: true },
      });

      const patchCall = mockedPatchComposeWithTopologyHosts.mock.calls[0][1] as Map<string, string>;
      expect(patchCall.get('api-proxy')).toBe('172.30.0.30');
    });

    it('patches topology hosts with squid-proxy when the peerIps map is initially empty', async () => {
      // Return empty map — after set('squid-proxy') it will have 1 entry, so patch IS called.
      // Test that it is NOT called when the final map is empty: that can't happen since squid-proxy is always added.
      // Instead verify normal path works with non-empty map.
      await runNetworkIsolationWorkflow({
        peerIps: new Map<string, string>(),
        configOverrides: { topologyAttach: ['peer'], containerRuntime: 'gvisor' },
      });

      // squid-proxy is always added so peerIps.size > 0 → patch IS called
      expect(mockedPatchComposeWithTopologyHosts).toHaveBeenCalled();
    });

    it('pre-registers topology hosts under network isolation for non-gVisor runtime too', async () => {
      // Embedded DNS is also unreliable on ARC/DinD with the standard runtime,
      // so pre-registration must happen for all network-isolation runs, not
      // only gVisor.
      await runNetworkIsolationWorkflow({
        peerIps: new Map([['mcp-gateway', '172.30.0.100']]),
        configOverrides: { topologyAttach: ['mcp-gateway'] },
      });

      expect(mockedGetTopologyContainerIps).toHaveBeenCalledWith('awf-net', ['mcp-gateway']);
      const patchCall = mockedPatchComposeWithTopologyHosts.mock.calls[0][1] as Map<string, string>;
      expect(patchCall.get('squid-proxy')).toBe('172.30.0.10');
    });

    it('adds cli-proxy entry when difcProxyHost is set', async () => {
      await runNetworkIsolationWorkflow({
        peerIps: new Map([['peer', '10.0.0.1']]),
        configOverrides: { topologyAttach: ['peer'], difcProxyHost: 'proxy.corp.com:18443' },
      });

      const patchCall = mockedPatchComposeWithTopologyHosts.mock.calls[0][1] as Map<string, string>;
      expect(patchCall.get('cli-proxy')).toBe('172.30.0.50');
    });
  });
});
