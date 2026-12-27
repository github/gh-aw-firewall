import { mockNetworkConfig } from '../test-helpers/docker-test-fixtures.test-utils';
import { buildIptablesInitService } from './iptables-init-service';

describe('buildIptablesInitService', () => {
  const params = {
    networkConfig: mockNetworkConfig,
    initSignalDir: '/work/init',
    environment: { AWF_DNS_SERVERS: '1.1.1.1', UNRELATED: 'agent-only' },
  };

  it('passes only setup settings and uses the network configuration for Squid', () => {
    const service = buildIptablesInitService({
      ...params,
      agentService: { image: 'agent:latest' },
      environment: { ...params.environment, SQUID_PROXY_HOST: 'squid-proxy' },
    });

    expect(service.environment.SQUID_PROXY_HOST).toBe(mockNetworkConfig.squidIp);
    expect(service.environment.AWF_DNS_SERVERS).toBe('1.1.1.1');
    expect(service.environment).not.toHaveProperty('UNRELATED');
  });

  it.each([
    { image: 'agent:latest' },
    { build: { context: '/containers/agent', dockerfile: 'Dockerfile' } },
  ])('shares the agent image or build: %j', agentService => {
    const service = buildIptablesInitService({ ...params, agentService });
    expect(service).toMatchObject(agentService);
    expect(service).not.toHaveProperty('image' in agentService ? 'build' : 'image');
  });
});
