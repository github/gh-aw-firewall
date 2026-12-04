import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import type { WrapperConfig } from '../types';
import { runMainWorkflow } from '../cli-workflow';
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
  ])('retains a not-attempted readiness record when %s fails', async (dependency, stage) => {
    const wrapper = config();
    const failure = new Error('PRIVATE_PATH_TOKEN_HOSTNAME\nrepository-sentinel');
    const dependencies = {
      ensureFirewallNetwork: jest.fn(),
      setupHostIptables: jest.fn(),
      prepareEnclaves: jest.fn(),
      writeConfigs: jest.fn(),
      connectEnclaveGateway: jest.fn(),
      assertEnclaveGatewayReady: jest.fn(),
      startContainers: jest.fn(async (
        _workDir: string, _domains: string[], _logs?: string, _skipPull?: boolean,
        _networkReady?: () => Promise<void>, infrastructureReady?: () => Promise<void>,
      ) => infrastructureReady?.()),
      runAgentCommand: jest.fn(),
    };
    dependencies[dependency as keyof typeof dependencies].mockRejectedValueOnce(failure);
    await expect(runMainWorkflow(wrapper, dependencies, {
      logger: { info: jest.fn(), success: jest.fn(), warn: jest.fn() },
      performCleanup: jest.fn(),
    })).rejects.toBe(failure);
    expect(getEnclaveStartupProgress(wrapper)).toMatchObject({
      stage, readiness: 'not-attempted', code: 'none', attempts: 0,
    });
    expect(JSON.stringify(getEnclaveStartupProgress(wrapper))).not.toContain(failure.message);
    expect(dependencies.assertEnclaveGatewayReady).not.toHaveBeenCalled();
    expect(dependencies.runAgentCommand).not.toHaveBeenCalled();
  });

  it('stages before config generation and container startup', async () => {
    const order: string[] = [];
    await runMainWorkflow(config(), {
      ensureFirewallNetwork: jest.fn(),
      setupHostIptables: jest.fn(),
      prepareEnclaves: jest.fn(async () => { order.push('prepareEnclaves'); }),
      writeConfigs: jest.fn(async () => { order.push('writeConfigs'); }),
      startContainers: jest.fn(async (
        _workDir: string, _domains: string[], _logs?: string, _skipPull?: boolean,
        _networkReady?: () => Promise<void>, infrastructureReady?: () => Promise<void>,
      ) => {
        order.push('startContainers');
        await infrastructureReady?.();
      }),
      connectEnclaveGateway: jest.fn(),
      assertEnclaveGatewayReady: jest.fn(),
      runAgentCommand: jest.fn(async () => ({ exitCode: 0 })),
    }, {
      logger: { info: jest.fn(), success: jest.fn(), warn: jest.fn() },
      performCleanup: jest.fn(),
    });
    expect(order.slice(0, 3)).toEqual(['prepareEnclaves', 'writeConfigs', 'startContainers']);
  });

  it('fails closed when lifecycle staging is absent', async () => {
    await expect(runMainWorkflow(config(), {
      ensureFirewallNetwork: jest.fn(),
      setupHostIptables: jest.fn(),
      writeConfigs: jest.fn(),
      startContainers: jest.fn(),
      runAgentCommand: jest.fn(),
    }, {
      logger: { info: jest.fn(), success: jest.fn(), warn: jest.fn() },
      performCleanup: jest.fn(),
    })).rejects.toThrow(/no staging implementation/);
  });

  it('attaches and proves both private gateways before primary-agent startup', async () => {
    const order: string[] = [];
    await runMainWorkflow(githubConfig(), {
      ensureFirewallNetwork: jest.fn(),
      setupHostIptables: jest.fn(),
      prepareEnclaves: jest.fn(),
      writeConfigs: jest.fn(),
      startContainers: jest.fn(async (
        _workDir: string,
        _domains: string[],
        _logs?: string,
        _skipPull?: boolean,
        _networkReady?: () => Promise<void>,
        infrastructureReady?: () => Promise<void>,
      ) => {
        order.push('infrastructure');
        await infrastructureReady?.();
      }),
      connectEnclaveGateway: jest.fn(async () => { order.push('mcp-connect'); }),
      connectEnclaveGithubGateway: jest.fn(async () => { order.push('github-connect'); }),
      assertEnclaveGithubGatewayReady: jest.fn(async () => { order.push('github-ready'); }),
      assertEnclaveGatewayReady: jest.fn(async () => { order.push('mcp-ready'); }),
      runAgentCommand: jest.fn(async () => {
        order.push('agent');
        return { exitCode: 0 };
      }),
    }, {
      logger: { info: jest.fn(), success: jest.fn(), warn: jest.fn() },
      performCleanup: jest.fn(),
    });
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
    const runAgentCommand = jest.fn();
    await expect(runMainWorkflow(githubConfig(), {
      ensureFirewallNetwork: jest.fn(),
      setupHostIptables: jest.fn(),
      prepareEnclaves: jest.fn(),
      writeConfigs: jest.fn(),
      startContainers: jest.fn(async (
        _workDir: string,
        _domains: string[],
        _logs?: string,
        _skipPull?: boolean,
        _networkReady?: () => Promise<void>,
        infrastructureReady?: () => Promise<void>,
      ) => infrastructureReady?.()),
      connectEnclaveGateway: jest.fn(),
      assertEnclaveGatewayReady: jest.fn(),
      runAgentCommand,
    }, {
      logger: { info: jest.fn(), success: jest.fn(), warn: jest.fn() },
      performCleanup: jest.fn(),
    })).rejects.toThrow(/enclave GitHub gateway .* requires/);
    expect(runAgentCommand).not.toHaveBeenCalled();
  });

  it('defers the dynamic handoff check to the single custodian in prepareEnclaves', async () => {
    // The handoff can be read exactly once, so the early structural gate must
    // not reject a dynamic entry before prepareEnclaves has taken custody.
    const order: string[] = [];
    await runMainWorkflow(dynamicConfig(), {
      ensureFirewallNetwork: jest.fn(),
      setupHostIptables: jest.fn(),
      prepareEnclaves: jest.fn(async () => { order.push('prepareEnclaves'); }),
      writeConfigs: jest.fn(async () => { order.push('writeConfigs'); }),
      startContainers: jest.fn(async (
        _workDir: string,
        _domains: string[],
        _logs?: string,
        _skipPull?: boolean,
        _networkReady?: () => Promise<void>,
        infrastructureReady?: () => Promise<void>,
      ) => {
        order.push('startContainers');
        await infrastructureReady?.();
      }),
      connectEnclaveGateway: jest.fn(),
      connectEnclaveGithubGateway: jest.fn(async () => { order.push('github-connect'); }),
      assertEnclaveGithubGatewayReady: jest.fn(),
      assertEnclaveGatewayReady: jest.fn(),
      startEnclaveDynamicDelegation: jest.fn(async () => { order.push('delegation'); }),
      runAgentCommand: jest.fn(async () => {
        order.push('agent');
        return { exitCode: 0 };
      }),
    }, {
      logger: { info: jest.fn(), success: jest.fn(), warn: jest.fn() },
      performCleanup: jest.fn(),
    });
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
    const runAgentCommand = jest.fn();
    await expect(runMainWorkflow(dynamicConfig(), {
      ensureFirewallNetwork: jest.fn(),
      setupHostIptables: jest.fn(),
      prepareEnclaves: jest.fn(),
      writeConfigs: jest.fn(),
      startContainers: jest.fn(async (
        _workDir: string,
        _domains: string[],
        _logs?: string,
        _skipPull?: boolean,
        _networkReady?: () => Promise<void>,
        infrastructureReady?: () => Promise<void>,
      ) => infrastructureReady?.()),
      connectEnclaveGateway: jest.fn(),
      connectEnclaveGithubGateway: jest.fn(),
      assertEnclaveGithubGatewayReady: jest.fn(),
      assertEnclaveGatewayReady: jest.fn(),
      runAgentCommand,
    }, {
      logger: { info: jest.fn(), success: jest.fn(), warn: jest.fn() },
      performCleanup: jest.fn(),
    })).rejects.toThrow(/dynamic requires the AWF-private delegation admission authority/);
    expect(runAgentCommand).not.toHaveBeenCalled();
  });
});
jest.mock('../session-artifact', () => ({
  ...jest.requireActual('../session-artifact'),
  beginSessionArtifact: jest.fn().mockReturnValue(true),
}));
