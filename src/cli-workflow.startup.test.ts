import {
  baseConfig, createOrderedWorkflowDependencies, createOrderedWorkflowOptions, enclaveConfig, runMainWorkflow,
} from './cli-workflow.test-utils';
import { createWorkflowDependencies, createWorkflowOptions } from './workflow.test-utils';
import type { WrapperConfig } from './types';
import { beginSessionArtifact } from './session-artifact';
import { preparePrivateHostSocketIsolation } from './private-host-sockets';
import { normalizeEnclavesConfig } from './parsers/enclave-parser';
import { getEnclaveStartupProgress, initializeEnclaveStartupProgress } from './enclave/startup-progress';
import { typedDynamicEnclavePolicyFixture } from './enclave/dynamic-policy.test-utils';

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
      startContainers: jest.fn().mockResolvedValue(undefined),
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
      connectEnclaveGithubGateway: jest.fn(),
      assertEnclaveGithubGatewayReady: jest.fn(),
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
});
