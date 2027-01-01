import * as fs from 'fs';
import execa from 'execa';

jest.mock('fs', () => {
  const actual = jest.requireActual('fs');
  return { ...actual, chmodSync: jest.fn(), chownSync: jest.fn() };
});
import {
  getActiveTestcontainersRun,
  startTestcontainersEnclave,
  stopTestcontainersEnclave,
} from './testcontainers-lifecycle';
import { logger } from '../logger';
import { ContainerTestcontainersPortProxy } from './testcontainers-port-proxy';
import { TestcontainersBroker } from './testcontainers-broker';
import { readEnclaveRunId } from './paths';
import { resolveDockerTarget } from './server-docker-target';
import type { WrapperConfig } from '../types';
import type { EnclavePaths } from './paths';

jest.mock('execa', () => ({ __esModule: true, default: jest.fn() }));
jest.mock('../docker-host', () => ({ getAwfDockerBinary: jest.fn(() => 'docker') }));
jest.mock('../host-identity', () => ({
  getSafeHostUid: jest.fn(() => '1000'),
  getSafeHostGid: jest.fn(() => '1001'),
}));
jest.mock('../logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('./paths', () => ({ readEnclaveRunId: jest.fn() }));
jest.mock('./server-docker-target', () => ({
  dockerArgs: jest.fn((_target: unknown, args: string[]) => args),
  dockerEnv: jest.fn(() => ({})),
  resolveDockerTarget: jest.fn(),
}));
jest.mock('./testcontainers-port-proxy', () => ({
  ContainerTestcontainersPortProxy: jest.fn(),
}));
jest.mock('./testcontainers-broker', () => ({
  TESTCONTAINERS_ENCLAVE_LABEL: 'enclave-label',
  TESTCONTAINERS_RUN_LABEL: 'run-label',
  TestcontainersBroker: jest.fn(),
}));

const execaMock = execa as unknown as jest.Mock;
const readRunIdMock = readEnclaveRunId as jest.Mock;
const resolveTargetMock = resolveDockerTarget as jest.Mock;
const PortProxyMock = ContainerTestcontainersPortProxy as unknown as jest.Mock;
const BrokerMock = TestcontainersBroker as unknown as jest.Mock;

const TARGET = { endpoint: 'unix:///var/run/docker.sock' };
const RUN_ID = 'abcdef1234567890';
const NETWORK = 'awf-tc-abcdef123456';

let workDir: string;
let paths: EnclavePaths;
let config: WrapperConfig;
let portProxy: { start: jest.Mock; close: jest.Mock };
let broker: { start: jest.Mock; stop: jest.Mock };

function ok(stdout = ''): { stdout: string } {
  return { stdout };
}

/** Routes execa calls by the docker subcommand they issue. */
function mockDocker(overrides: { gateway?: string; failCreate?: boolean; failInspect?: boolean } = {}): void {
  execaMock.mockImplementation(async (_bin: string, args: string[]) => {
    if (args[0] === 'network' && args[1] === 'create') {
      if (overrides.failCreate) throw new Error('create failed');
      return ok();
    }
    if (args[0] === 'network' && args[1] === 'inspect') {
      if (overrides.failInspect) throw new Error('inspect failed');
      return ok(overrides.gateway ?? '172.31.0.1\n');
    }
    if (args[0] === 'ps') return ok('c1\nc2\n');
    if (args[0] === 'volume' && args[1] === 'ls') return ok('v1\n');
    if (args[0] === 'network' && args[1] === 'ls') return ok('n1\n');
    return ok();
  });
}

function dockerCalls(sub: string, sub2?: string): string[][] {
  return execaMock.mock.calls
    .map((c) => c[1] as string[])
    .filter((a) => a[0] === sub && (sub2 === undefined || a[1] === sub2));
}

beforeEach(() => {
  jest.clearAllMocks();
  workDir = `/tmp/awf-test-${Math.random().toString(36).slice(2)}`;
  paths = {
    hostExecutorDir: '/host/exec',
    auditDir: '/host/audit',
  } as unknown as EnclavePaths;
  config = {
    workDir,
    containerWorkDir: '/work',
    imageRegistry: 'example.io/reg',
    imageTag: 'v9',
    allowedDomains: ['github.com'],
    enclaves: { testcontainers: { enabled: true, timeout: 600, maxPorts: 4, ryuk: 'scoped-broker' } },
  } as unknown as WrapperConfig;

  readRunIdMock.mockReturnValue(RUN_ID);
  resolveTargetMock.mockResolvedValue(TARGET);
  portProxy = {
    start: jest.fn().mockResolvedValue('172.31.0.2'),
    close: jest.fn().mockResolvedValue(undefined),
  };
  PortProxyMock.mockImplementation(() => portProxy);
  broker = {
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
  };
  BrokerMock.mockImplementation(() => broker);
  mockDocker();
});

afterEach(async () => {
  await stopTestcontainersEnclave(config);
});

describe('getActiveTestcontainersRun', () => {
  it('returns undefined when no run is active for the workDir', () => {
    expect(getActiveTestcontainersRun('/nonexistent')).toBeUndefined();
  });
});

describe('startTestcontainersEnclave', () => {
  it('rejects when testcontainers enclave is disabled', async () => {
    config.enclaves = { testcontainers: { enabled: false, timeout: 600, maxPorts: 4, ryuk: 'disabled' } } as never;
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow('Invalid testcontainers enclave run');
  });

  it('rejects when enclaves config is missing', async () => {
    delete (config as { enclaves?: unknown }).enclaves;
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow('Invalid testcontainers enclave run');
  });

  it('rejects when run id is missing', async () => {
    readRunIdMock.mockReturnValue(undefined);
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow('Invalid testcontainers enclave run');
  });

  it('rejects when a run is already active for the workDir', async () => {
    await startTestcontainersEnclave(config, paths);
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow('Invalid testcontainers enclave run');
  });

  it('starts the enclave and exposes the active run', async () => {
    await startTestcontainersEnclave(config, paths);

    expect(getActiveTestcontainersRun(workDir)).toEqual({
      runId: RUN_ID,
      networkName: NETWORK,
      gatewayIp: '172.31.0.2',
      socketPath: '/host/exec/testcontainers-docker.sock',
      ryuk: 'scoped-broker',
    });
    const create = dockerCalls('network', 'create')[0];
    expect(create).toContain('--internal');
    expect(create).toContain(NETWORK);
    expect(PortProxyMock).toHaveBeenCalledWith(expect.objectContaining({
      proxyImage: 'example.io/reg/api-proxy:v9',
      maxPorts: 4,
      networkName: NETWORK,
    }));
    expect(fs.chmodSync).toHaveBeenCalledWith('/host/exec/testcontainers-docker.sock', 0o660);
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('Testcontainers enclave ready'));
  });

  it('uses default registry, tag, and cwd when config omits them', async () => {
    delete config.imageRegistry;
    delete config.imageTag;
    delete config.containerWorkDir;
    await startTestcontainersEnclave(config, paths);
    expect(PortProxyMock).toHaveBeenCalledWith(expect.objectContaining({
      proxyImage: 'ghcr.io/github/gh-aw-firewall/api-proxy:latest',
    }));
    expect(BrokerMock).toHaveBeenCalledWith(expect.objectContaining({ workspaceDir: process.cwd() }));
  });

  it('throws when the gateway IP cannot be resolved, without starting the proxy', async () => {
    mockDocker({ gateway: 'not-an-ip' });
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow(
      /Failed to resolve IPv4 gateway/,
    );
    expect(portProxy.start).not.toHaveBeenCalled();
    expect(dockerCalls('network', 'rm')).toContainEqual(['network', 'rm', NETWORK]);
    expect(getActiveTestcontainersRun(workDir)).toBeUndefined();
  });

  it('cleans up the network when inspection fails', async () => {
    mockDocker({ failInspect: true });
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow('inspect failed');
    expect(dockerCalls('network', 'rm')).toContainEqual(['network', 'rm', NETWORK]);
    expect(portProxy.start).not.toHaveBeenCalled();
  });

  it('propagates network creation failure', async () => {
    mockDocker({ failCreate: true });
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow('create failed');
    expect(portProxy.start).not.toHaveBeenCalled();
    expect(dockerCalls('network', 'rm')).toHaveLength(0);
  });

  it('cleans up resources and rethrows when port proxy start fails', async () => {
    portProxy.start.mockRejectedValue(new Error('proxy boom'));
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow('proxy boom');

    expect(dockerCalls('rm')).toHaveLength(1);
    expect(dockerCalls('volume', 'rm')).toHaveLength(1);
    expect(dockerCalls('network', 'rm').map((a) => a[2])).toEqual(expect.arrayContaining(['n1', NETWORK]));
    expect(broker.start).not.toHaveBeenCalled();
    expect(getActiveTestcontainersRun(workDir)).toBeUndefined();
  });

  it('closes proxy, cleans up, and rethrows when broker start fails', async () => {
    broker.start.mockRejectedValue(new Error('broker boom'));
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow('broker boom');

    expect(portProxy.close).toHaveBeenCalledTimes(1);
    expect(dockerCalls('rm')).toHaveLength(1);
    expect(getActiveTestcontainersRun(workDir)).toBeUndefined();
  });

  it('continues cleanup and preserves the broker error when proxy close fails', async () => {
    const brokerError = new Error('broker boom');
    const closeError = new Error('close failed');
    broker.start.mockRejectedValue(brokerError);
    portProxy.close.mockRejectedValue(closeError);

    await expect(startTestcontainersEnclave(config, paths)).rejects.toBe(brokerError);
    expect(logger.warn).toHaveBeenCalledWith('Testcontainers port proxy close failed', closeError);
    expect(dockerCalls('rm')).toHaveLength(1);
    expect(dockerCalls('volume', 'rm')).toHaveLength(1);
    expect(dockerCalls('network', 'rm').map((a) => a[2])).toEqual(expect.arrayContaining(['n1', NETWORK]));
    expect(getActiveTestcontainersRun(workDir)).toBeUndefined();
  });

  it('preserves the startup error if resource cleanup fails', async () => {
    const proxyError = new Error('proxy boom');
    const cleanupError = new Error('docker down');
    portProxy.start.mockRejectedValue(proxyError);
    execaMock.mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'network' && args[1] === 'inspect') return ok('172.31.0.1');
      if (args[0] === 'ps') throw cleanupError;
      return ok();
    });

    await expect(startTestcontainersEnclave(config, paths)).rejects.toBe(proxyError);
    expect(logger.warn).toHaveBeenCalledWith('Testcontainers resource cleanup failed', cleanupError);
  });

  it('stops the broker if socket permissions cannot be set', async () => {
    const chmodError = new Error('chmod failed');
    (fs.chmodSync as jest.Mock).mockImplementationOnce(() => { throw chmodError; });

    await expect(startTestcontainersEnclave(config, paths)).rejects.toBe(chmodError);
    expect(broker.stop).toHaveBeenCalledTimes(1);
    expect(portProxy.close).toHaveBeenCalledTimes(1);
    expect(dockerCalls('network', 'rm')).toContainEqual(['network', 'rm', NETWORK]);
  });

  it('skips cleanup of containers and volumes when none match the run label', async () => {
    mockDocker();
    execaMock.mockImplementation(async (_bin: string, args: string[]) => {
      if (args[0] === 'network' && args[1] === 'inspect') return ok('172.31.0.1');
      if (args[0] === 'network' && args[1] === 'create') return ok();
      if (args[0] === 'ps' || args[0] === 'volume') return ok('');
      if (args[0] === 'network' && args[1] === 'ls') return ok('');
      return ok();
    });
    portProxy.start.mockRejectedValue(new Error('proxy boom'));
    await expect(startTestcontainersEnclave(config, paths)).rejects.toThrow('proxy boom');

    expect(dockerCalls('rm')).toHaveLength(0);
    expect(dockerCalls('volume', 'rm')).toHaveLength(0);
    // Only the explicitly named network is removed.
    expect(dockerCalls('network', 'rm')).toEqual([['network', 'rm', NETWORK]]);
  });
});

describe('stopTestcontainersEnclave', () => {
  it('is a no-op when no run is active', async () => {
    await expect(stopTestcontainersEnclave(config)).resolves.toBeUndefined();
    expect(execaMock).not.toHaveBeenCalled();
  });

  it('stops broker, closes port proxy, cleans up resources, and clears state', async () => {
    await startTestcontainersEnclave(config, paths);
    await stopTestcontainersEnclave(config);

    expect(broker.stop).toHaveBeenCalledTimes(1);
    expect(portProxy.close).toHaveBeenCalledTimes(1);
    expect(dockerCalls('rm')).toHaveLength(1);
    expect(getActiveTestcontainersRun(workDir)).toBeUndefined();
  });

  it('continues cleanup and logs a warning when broker stop fails', async () => {
    await startTestcontainersEnclave(config, paths);
    broker.stop.mockRejectedValue(new Error('stop failed'));
    await stopTestcontainersEnclave(config);

    expect(logger.warn).toHaveBeenCalledWith('Testcontainers broker stop failed', expect.any(Error));
    expect(portProxy.close).toHaveBeenCalled();
    expect(getActiveTestcontainersRun(workDir)).toBeUndefined();
  });

  it('logs warnings when port proxy close or resource cleanup fail', async () => {
    await startTestcontainersEnclave(config, paths);
    portProxy.close.mockRejectedValue(new Error('close failed'));
    execaMock.mockRejectedValue(new Error('docker down'));
    await stopTestcontainersEnclave(config);

    expect(logger.warn).toHaveBeenCalledWith('Testcontainers port proxy close failed', expect.any(Error));
    expect(logger.warn).toHaveBeenCalledWith('Testcontainers resource cleanup failed', expect.any(Error));
    expect(getActiveTestcontainersRun(workDir)).toBeUndefined();
  });

  it('coalesces concurrent stop calls into a single teardown', async () => {
    await startTestcontainersEnclave(config, paths);
    await Promise.all([stopTestcontainersEnclave(config), stopTestcontainersEnclave(config)]);

    expect(broker.stop).toHaveBeenCalledTimes(1);
    expect(portProxy.close).toHaveBeenCalledTimes(1);
  });
});
