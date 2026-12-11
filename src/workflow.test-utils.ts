import type { WorkflowDependencies, WorkflowOptions } from './workflow-stages/context';

export const createLogger = () => ({
  info: jest.fn(),
  success: jest.fn(),
  warn: jest.fn(),
});

export const createStartContainers = (onStart?: () => void): WorkflowDependencies['startContainers'] =>
  jest.fn(async (_workDir, _domains, _logs, _skipPull, _networkReady, infrastructureReady) => {
    onStart?.();
    await infrastructureReady?.();
  });

export const createWorkflowDependencies = (
  overrides: Partial<WorkflowDependencies> = {}
): WorkflowDependencies => ({
  ensureFirewallNetwork: jest.fn().mockResolvedValue({
    squidIp: '172.30.0.10',
    agentIp: '172.30.0.20',
    proxyIp: '172.30.0.30',
    subnet: '172.30.0.0/24',
  }),
  setupHostIptables: jest.fn().mockResolvedValue(undefined),
  prepareEnclaves: jest.fn().mockResolvedValue(undefined),
  writeConfigs: jest.fn().mockResolvedValue(undefined),
  startContainers: createStartContainers(),
  connectEnclaveGateway: jest.fn().mockResolvedValue(undefined),
  assertEnclaveGatewayReady: jest.fn().mockResolvedValue(undefined),
  runAgentCommand: jest.fn().mockResolvedValue({ exitCode: 0 }),
  ...overrides,
});

export const createWorkflowOptions = (
  overrides: Partial<WorkflowOptions> = {}
): WorkflowOptions => ({
  logger: createLogger(),
  performCleanup: jest.fn().mockResolvedValue(undefined),
  ...overrides,
});
