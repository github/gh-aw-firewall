import { runMainWorkflow } from './cli-workflow';
import type { WorkflowDependencies, WorkflowOptions } from './workflow-stages/context';
import { createWorkflowDependencies, createWorkflowOptions } from './workflow.test-utils';
import type { WrapperConfig } from './types';
import { normalizeEnclavesConfig } from './parsers/enclave-parser';

// Load the workflow through this module so Jest installs the mocks before its imports.
export { runMainWorkflow };

jest.mock('./session-artifact', () => ({
  ...jest.requireActual('./session-artifact'),
  beginSessionArtifact: jest.fn().mockReturnValue(true),
}));
jest.mock('./harness-observation', () => ({ observeHarness: jest.fn().mockResolvedValue(undefined) }));
jest.mock('./private-host-sockets', () => ({ preparePrivateHostSocketIsolation: jest.fn() }));
jest.mock('./agent-runtime-start');

jest.mock('./topology', () => ({
  TOPOLOGY_NETWORK_NAME: 'awf-net',
  getTopologyContainerIps: jest.fn(async () => new Map()),
  patchComposeWithTopologyHosts: jest.fn(),
  connectTopologyContainers: jest.fn(),
  assertTopologySupported: jest.fn(),
}));

jest.mock('./container-runtime', () => ({
  runtimeNeedsStaticDns: jest.fn().mockReturnValue(false),
  runtimeUsesComposeAgent: jest.fn().mockReturnValue(true),
}));

export const baseConfig: WrapperConfig = {
  allowedDomains: ['github.com'],
  agentCommand: 'echo "hello"',
  logLevel: 'info',
  keepContainers: false,
  workDir: '/tmp/awf-test',
  imageRegistry: 'registry',
  imageTag: 'latest',
  buildLocal: false,
};

export const enclaveConfig: WrapperConfig = {
  ...baseConfig,
  networkIsolation: true,
  topologyAttach: ['awmg-mcpg'],
  enclaves: normalizeEnclavesConfig([
    { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
  ]),
};

export const createOrderedWorkflowDependencies = (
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

export const createOrderedWorkflowOptions = (
  callOrder: string[],
  overrides: Partial<WorkflowOptions> = {}
): WorkflowOptions => createWorkflowOptions({
  performCleanup: jest.fn().mockImplementation(async () => {
    callOrder.push('performCleanup');
  }),
  ...overrides,
});

export const runWorkflowWithDefaults = async (
  config: WrapperConfig = baseConfig,
  dependencyOverrides: Partial<WorkflowDependencies> = {},
  optionOverrides: Partial<WorkflowOptions> = {}
) => {
  const dependencies = createWorkflowDependencies(dependencyOverrides);
  const options = createWorkflowOptions(optionOverrides);
  const exitCode = await runMainWorkflow(config, dependencies, options);

  return { dependencies, options, exitCode };
};
