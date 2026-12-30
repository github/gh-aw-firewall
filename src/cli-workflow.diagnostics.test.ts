import {
  baseConfig, createOrderedWorkflowDependencies, createOrderedWorkflowOptions, runMainWorkflow, runWorkflowWithDefaults,
} from './cli-workflow.test-utils';
import { createLogger } from './workflow.test-utils';
import type { WrapperConfig } from './types';
import type { HostAccessConfig } from './host-iptables';
import { ensureAgentRuntimeStartMarker } from './agent-runtime-start';
import { runtimeUsesComposeAgent } from './container-runtime';

describe('runMainWorkflow', () => {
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
});
