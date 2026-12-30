import {
  baseConfig, createOrderedWorkflowDependencies, createOrderedWorkflowOptions, runMainWorkflow, runWorkflowWithDefaults,
} from './cli-workflow.test-utils';
import { createLogger, createWorkflowDependencies, createWorkflowOptions } from './workflow.test-utils';
import type { WrapperConfig } from './types';
import * as topology from './topology';

describe('runMainWorkflow', () => {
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
