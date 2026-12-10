import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import type { WrapperConfig } from '../types';
import { runMainWorkflow } from '../cli-workflow';
import { createStartContainers, createWorkflowDependencies, createWorkflowOptions } from '../workflow.test-utils';
import { typedDynamicEnclavePolicyFixture } from './dynamic-policy.test-utils';
import { getEnclaveStartupProgress } from './startup-progress';

jest.mock('../container-runtime', () => ({
  runtimeNeedsStaticDns: jest.fn().mockReturnValue(false),
  runtimeUsesComposeAgent: jest.fn().mockReturnValue(true),
}));

let workDir: string;

function config(): WrapperConfig {
  return {
    workDir,
    networkIsolation: true,
    enclaves: normalizeEnclavesConfig([
      { script: {}, repos: [{ repo: 'octo/private', sensitivity: 'internal' }] },
    ]),
  } as WrapperConfig;
}

function githubConfig(): WrapperConfig {
  return {
    ...config(),
    enableApiProxy: true,
    copilotGithubToken: 'copilot-test-token',
    enclaves: normalizeEnclavesConfig([{
      agent: {
        model: 'trusted-model',
        github: { cli: 'issues-read-v1' },
      },
      repos: [{ repo: 'octo/private', sensitivity: 'internal' }],
    }]),
  } as WrapperConfig;
}

function dynamicConfig(): WrapperConfig {
  return {
    ...config(),
    enableApiProxy: true,
    copilotGithubToken: 'copilot-test-token',
    enclaves: normalizeEnclavesConfig([{
      agent: { model: 'trusted-model' },
      dynamic: typedDynamicEnclavePolicyFixture() as never,
    }]),
  } as WrapperConfig;
}

describe('unified enclave workflow integration', () => {
  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-enclave-test-'));
    fs.mkdirSync(path.join(workDir, 'api-proxy-logs'));
  });

  afterEach(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it.each([
    ['prepareEnclaves', 'enclave-preflight'],
    ['writeConfigs', 'compose-config'],
    ['startContainers', 'containers'],
    ['connectEnclaveGateway', 'gateway-attach'],
  ] as const)('retains a not-attempted readiness record when %s fails', async (dependency, stage) => {
    const wrapper = config();
    const failure = new Error('PRIVATE_PATH_TOKEN_HOSTNAME\nrepository-sentinel');
    const dependencies = createWorkflowDependencies({
      [dependency]: jest.fn().mockRejectedValueOnce(failure),
    });
    await expect(runMainWorkflow(wrapper, dependencies, createWorkflowOptions())).rejects.toBe(failure);
    expect(getEnclaveStartupProgress(wrapper)).toMatchObject({
      stage, readiness: 'not-attempted', code: 'none', attempts: 0,
    });
    expect(JSON.stringify(getEnclaveStartupProgress(wrapper))).not.toContain(failure.message);
    expect(dependencies.assertEnclaveGatewayReady).not.toHaveBeenCalled();
    expect(dependencies.runAgentCommand).not.toHaveBeenCalled();
  });

  it('completes script enclave readiness with the default workflow dependencies', async () => {
    const wrapper = config();
    const dependencies = createWorkflowDependencies();
    await expect(runMainWorkflow(wrapper, dependencies, createWorkflowOptions())).resolves.toBe(0);
    expect(dependencies.assertEnclaveGatewayReady).toHaveBeenCalledWith(wrapper);
    expect(getEnclaveStartupProgress(wrapper)?.startupChecks?.ready).toBe(true);
  });

  it('stages before config generation and container startup', async () => {
    const order: string[] = [];
    await runMainWorkflow(config(), createWorkflowDependencies({
      prepareEnclaves: jest.fn(async () => { order.push('prepareEnclaves'); }),
      writeConfigs: jest.fn(async () => { order.push('writeConfigs'); }),
      startContainers: createStartContainers(() => order.push('startContainers')),
    }), createWorkflowOptions());
    expect(order.slice(0, 3)).toEqual(['prepareEnclaves', 'writeConfigs', 'startContainers']);
  });

  it('fails closed when lifecycle staging is absent', async () => {
    const dependencies = createWorkflowDependencies({ prepareEnclaves: undefined });
    await expect(runMainWorkflow(config(), dependencies, createWorkflowOptions()))
      .rejects.toThrow(/no staging implementation/);
  });

  it('attaches and proves both private gateways before primary-agent startup', async () => {
    const order: string[] = [];
    await runMainWorkflow(githubConfig(), createWorkflowDependencies({
      startContainers: createStartContainers(() => order.push('infrastructure')),
      connectEnclaveGateway: jest.fn(async () => { order.push('mcp-connect'); }),
      connectEnclaveGithubGateway: jest.fn(async () => { order.push('github-connect'); }),
      assertEnclaveGithubGatewayReady: jest.fn(async () => { order.push('github-ready'); }),
      assertEnclaveGatewayReady: jest.fn(async () => { order.push('mcp-ready'); }),
      runAgentCommand: jest.fn(async () => {
        order.push('agent');
        return { exitCode: 0 };
      }),
    }), createWorkflowOptions());
    expect(order).toEqual([
      'infrastructure',
      'mcp-connect',
      'github-connect',
      'github-ready',
      'mcp-ready',
      'agent',
    ]);
  });

  it('fails before agent startup when the GitHub gateway lifecycle is absent', async () => {
    const dependencies = createWorkflowDependencies();
    await expect(runMainWorkflow(githubConfig(), dependencies, createWorkflowOptions()))
      .rejects.toThrow(/enclave GitHub gateway .* requires/);
    expect(dependencies.runAgentCommand).not.toHaveBeenCalled();
  });

  it('defers the dynamic handoff check to the single custodian in prepareEnclaves', async () => {
    // The handoff can be read exactly once, so the early structural gate must
    // not reject a dynamic entry before prepareEnclaves has taken custody.
    const order: string[] = [];
    await runMainWorkflow(dynamicConfig(), createWorkflowDependencies({
      prepareEnclaves: jest.fn(async () => { order.push('prepareEnclaves'); }),
      writeConfigs: jest.fn(async () => { order.push('writeConfigs'); }),
      startContainers: createStartContainers(() => order.push('startContainers')),
      connectEnclaveGithubGateway: jest.fn(async () => { order.push('github-connect'); }),
      assertEnclaveGithubGatewayReady: jest.fn(),
      startEnclaveDynamicDelegation: jest.fn(async () => { order.push('delegation'); }),
      runAgentCommand: jest.fn(async () => {
        order.push('agent');
        return { exitCode: 0 };
      }),
    }), createWorkflowOptions());
    expect(order).toEqual([
      'prepareEnclaves',
      'writeConfigs',
      'startContainers',
      'github-connect',
      'delegation',
      'agent',
    ]);
  });

  it('fails before agent startup when the dynamic admission authority is absent', async () => {
    const dependencies = createWorkflowDependencies({
      connectEnclaveGithubGateway: jest.fn(),
      assertEnclaveGithubGatewayReady: jest.fn(),
    });
    await expect(runMainWorkflow(dynamicConfig(), dependencies, createWorkflowOptions()))
      .rejects.toThrow(/dynamic requires the AWF-private delegation admission authority/);
    expect(dependencies.runAgentCommand).not.toHaveBeenCalled();
  });
});
jest.mock('../session-artifact', () => ({
  ...jest.requireActual('../session-artifact'),
  beginSessionArtifact: jest.fn().mockReturnValue(true),
}));
