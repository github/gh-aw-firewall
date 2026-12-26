import { chooseInfrastructureIp, cidrsOverlap } from './ipv4-cidr';

describe('cidrsOverlap', () => {
  it.each([
    ['0.0.0.0/0', '192.168.1.1/32', true],
    ['192.168.1.0/24', '192.168.1.255/32', true],
    ['192.168.1.0/25', '192.168.1.128/25', false],
    ['192.168.1.0/32', '192.168.1.1/32', false],
    ['192.168.1.256/24', '192.168.1.0/24', false],
    ['192.168.1.0', '192.168.1.0/24', false],
  ])('compares %s and %s in either order', (first, second, expected) => {
    expect(cidrsOverlap(first, second)).toBe(expected);
    expect(cidrsOverlap(second, first)).toBe(expected);
  });
});

describe('chooseInfrastructureIp', () => {
  const options = {
    infrastructureBridge: 'awfbr0',
    enableApiProxy: true,
    tapOwnerUid: 1000,
    tapOwnerGid: 1000,
  };

  it('skips reserved, live and control peer addresses', () => {
    expect(chooseInfrastructureIp({
      ...options,
      controlPeer: { ip: '172.30.0.22', ports: [443] },
      controlPeers: [{ ip: '172.30.0.23', ports: [443] }],
    }, new Set(['172.30.0.20']), new Set(['172.30.0.21']))).toBe('172.30.0.24');
  });

  it('uses the dedicated subnet for enclave agents', () => {
    expect(chooseInfrastructureIp({
      ...options,
      enclaveAgent: { apiProxyPort: 10002, githubDataPlane: true },
    }, new Set(), new Set())).toBe('172.31.0.20');
  });

  it('wraps around to the last free address and fails when exhausted', () => {
    const live = new Set(Array.from({ length: 252 }, (_, i) => `172.30.0.${i + 3}`));
    expect(chooseInfrastructureIp(options, new Set(), live)).toBe('172.30.0.2');
    live.add('172.30.0.2');
    expect(() => chooseInfrastructureIp(options, new Set(), live))
      .toThrow('No unused microVM infrastructure address');
  });
});
