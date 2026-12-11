import { generateDockerCompose } from './compose-generator';
import { mockNetworkConfig } from './test-helpers/docker-test-fixtures.test-utils';
import { setupComposeTestFixture } from './test-helpers/compose-test-fixture.test-utils';
import { publishMicrovmApiProxyPorts } from './compose-generator/microvm-ports';
import { DockerComposeConfig } from './types';
import { API_PROXY_PORTS } from './types/ports';

// This mock must remain per-file because jest.mock() is hoisted before imports.
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('execa', () => require('./test-helpers/mock-execa.test-utils').execaMockFactory());

const fixture = setupComposeTestFixture();

describe('generateDockerCompose: gVisor runtime (non-iptables compose agent)', () => {
  it('omits iptables-init but keeps the compose agent when networkIsolation is false', () => {
    const config = fixture.withConfig({
      containerRuntime: 'gvisor',
      networkIsolation: false,
    });
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.services.agent).toBeDefined();
    expect(result.services['iptables-init']).toBeUndefined();
  });

  it('sets AWF_SKIP_IPTABLES_INIT (not AWF_NETWORK_ISOLATION) in the agent environment', () => {
    const config = fixture.withConfig({
      containerRuntime: 'gvisor',
      networkIsolation: false,
    });
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.services.agent.environment?.AWF_SKIP_IPTABLES_INIT).toBe('1');
    expect(result.services.agent.environment?.AWF_NETWORK_ISOLATION).toBeUndefined();
  });

  it('treats the raw runsc runtime name the same as gvisor', () => {
    const config = fixture.withConfig({
      containerRuntime: 'runsc',
      networkIsolation: false,
    });
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.services.agent).toBeDefined();
    expect(result.services['iptables-init']).toBeUndefined();
    expect(result.services.agent.environment?.AWF_SKIP_IPTABLES_INIT).toBe('1');
  });
});

describe('generateDockerCompose: microVM runtime (sbx)', () => {
  it('still forwards the mount preparation hooks when the compose agent is omitted', () => {
    const effectiveHome = `${fixture.config.workDir}/effective-home`;
    const pathExists = jest.fn(() => false);
    const prepareNestedMountpoints = jest.fn((volumes: string[]) => volumes);
    const result = generateDockerCompose(fixture.withConfig({
      containerRuntime: 'sbx',
    }), mockNetworkConfig, undefined, undefined, { effectiveHome, pathExists, prepareNestedMountpoints });

    expect(result.services.agent).toBeUndefined();
    expect(pathExists).toHaveBeenCalledWith(`${effectiveHome}/.copilot`);
    expect(prepareNestedMountpoints).toHaveBeenCalledTimes(1);
    expect(prepareNestedMountpoints).toHaveBeenCalledWith(
      expect.any(Array), expect.any(Number), expect.any(Number), expect.any(Function),
      expect.objectContaining({ sensitiveTmpfs: [] }),
    );
  });

  it('omits compose agent and agent-only helper services', () => {
    const config = fixture.withConfig({
      containerRuntime: 'sbx',
      runnerTopology: 'arc-dind' as const,
      networkIsolation: false,
    });
    const result = generateDockerCompose(config, mockNetworkConfig);

    expect(result.services.agent).toBeUndefined();
    expect(result.services['iptables-init']).toBeUndefined();
    expect(result.services['sysroot-stage']).toBeUndefined();
    expect(result.volumes?.sysroot).toBeUndefined();
  });

  it('publishes api-proxy ports when api-proxy is enabled', () => {
    const config = fixture.withConfig({
      containerRuntime: 'sbx',
      runnerTopology: 'arc-dind' as const,
      networkIsolation: false,
      enableApiProxy: true,
    });
    const networkWithProxy = {
      ...mockNetworkConfig,
      proxyIp: '172.30.0.30',
    };
    const result = generateDockerCompose(config, networkWithProxy);

    expect(result.services['api-proxy']).toBeDefined();
    const ports = result.services['api-proxy'].ports;
    expect(ports).toContain('10000:10000');
    expect(ports).toContain('10001:10001');
    expect(ports).toContain('10002:10002');
    expect(ports).toContain('10003:10003');
    expect(ports).toContain('10004:10004');
  });

  it('attaches api-proxy to awf-ext in network-isolation mode for port publishing', () => {
    const config = fixture.withConfig({
      containerRuntime: 'sbx',
      runnerTopology: 'arc-dind' as const,
      networkIsolation: true,
      enableApiProxy: true,
    });
    const networkWithProxy = {
      ...mockNetworkConfig,
      proxyIp: '172.30.0.30',
    };
    const result = generateDockerCompose(config, networkWithProxy);

    expect(result.services['api-proxy']).toBeDefined();
    const networks = result.services['api-proxy'].networks as Record<string, any>;
    expect(networks['awf-ext']).toBeDefined();
    expect(result.services['api-proxy'].ports).toContain('10002:10002');
  });
});

describe('publishMicrovmApiProxyPorts', () => {
  it.each([false, true])('preserves existing ports and network attachments (networkIsolation=%s)', (networkIsolation) => {
    const proxyService = {
      ports: ['9000:9000'],
      networks: { 'awf-net': { ipv4_address: '172.30.0.30' }, 'awf-routing': {} },
    };
    const services: DockerComposeConfig['services'] = { 'api-proxy': proxyService };
    const ports = proxyService.ports;
    publishMicrovmApiProxyPorts(fixture.withConfig({ containerRuntime: 'sbx', networkIsolation }), services);

    expect(services['api-proxy']).toBe(proxyService);
    expect(proxyService.ports).toBe(ports);
    expect(proxyService.ports).toEqual(['9000:9000', ...Object.values(API_PROXY_PORTS).map(port => `${port}:${port}`)]);
    expect(proxyService.networks).toEqual({
      'awf-net': { ipv4_address: '172.30.0.30' },
      'awf-routing': {},
      ...(networkIsolation ? { 'awf-ext': {} } : {}),
    });
  });

  it.each([undefined, 'gvisor', 'runsc'])('does not publish ports for compose-agent runtime %s', (containerRuntime) => {
    const services = { 'api-proxy': { ports: ['9000:9000'], networks: { 'awf-net': {} } } };
    const before = structuredClone(services);

    publishMicrovmApiProxyPorts(fixture.withConfig({ containerRuntime, networkIsolation: true }), services);

    expect(services).toEqual(before);
  });

  it.each([false, true])('keeps Cloud Hypervisor proxy on its private bridge (networkIsolation=%s)', (networkIsolation) => {
    const config = fixture.withConfig({
      containerRuntime: 'cloud-hypervisor', networkIsolation, enableApiProxy: true,
    });
    const result = generateDockerCompose(config, { ...mockNetworkConfig, proxyIp: '172.30.0.30' });
    expect(result.services['api-proxy'].ports).toBeUndefined();
    expect(result.services['api-proxy'].networks).toHaveProperty('awf-net');
    expect(result.services['api-proxy'].networks).not.toHaveProperty('awf-ext');
  });

  it('does not alter other services when the API proxy is absent', () => {
    const services = { 'squid-proxy': { ports: ['3128:3128'] } };
    const before = structuredClone(services);

    publishMicrovmApiProxyPorts(fixture.withConfig({ containerRuntime: 'sbx', networkIsolation: true }), services);

    expect(services).toEqual(before);
  });
});
