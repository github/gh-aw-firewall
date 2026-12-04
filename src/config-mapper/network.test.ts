import { mapNetworkConfig } from './network';

describe('mapNetworkConfig', () => {
  it('maps network fields and joins CLI lists', () => {
    expect(mapNetworkConfig({
      allowDomains: ['github.com', 'example.com'],
      blockDomains: ['blocked.example.com'],
      dnsServers: ['1.1.1.1', '1.0.0.1'],
      subnet: '172.30.0.0/24',
      upstreamProxy: 'http://proxy.example.com:3128',
      isolation: false,
      verifySbxEgress: false,
      topologyAttach: ['gateway'],
    })).toStrictEqual({
      allowDomains: 'github.com,example.com',
      blockDomains: 'blocked.example.com',
      dnsServers: '1.1.1.1,1.0.0.1',
      networkSubnet: '172.30.0.0/24',
      upstreamProxy: 'http://proxy.example.com:3128',
      networkIsolation: false,
      verifySbxEgress: false,
      topologyAttach: ['gateway'],
    });
  });

  it.each([undefined, {}, { allowDomains: [], blockDomains: [], dnsServers: [] }])(
    'keeps absent and empty lists undefined (%j)',
    (config) => {
      expect(mapNetworkConfig(config)).toStrictEqual({
        allowDomains: undefined,
        blockDomains: undefined,
        dnsServers: undefined,
        networkSubnet: undefined,
        upstreamProxy: undefined,
        networkIsolation: undefined,
        verifySbxEgress: undefined,
        topologyAttach: undefined,
      });
    },
  );
});
