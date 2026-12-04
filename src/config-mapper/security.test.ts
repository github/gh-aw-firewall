import type { AwfFileConfig } from '../config-file';
import { mapSecurityConfig } from './security';

describe('mapSecurityConfig', () => {
  it('maps security fields without losing explicit false values', () => {
    expect(mapSecurityConfig({
      sslBump: false,
      legacySecurity: false,
      enableDlp: false,
      enableHostAccess: false,
      allowHostPorts: ['8080', '9000-9010'],
      allowHostServicePorts: '3000',
      difcProxy: { host: 'proxy.example.com', caCert: '/certs/ca.pem' },
    })).toStrictEqual({
      sslBump: false,
      legacySecurity: false,
      enableDlp: false,
      enableHostAccess: false,
      allowHostPorts: '8080,9000-9010',
      allowHostServicePorts: '3000',
      difcProxyHost: 'proxy.example.com',
      difcProxyCaCert: '/certs/ca.pem',
    });
  });

  it.each([undefined, '', [], ['8080', '9000']])('preserves port-list semantics (%j)', (ports) => {
    const expected = Array.isArray(ports) ? ports.join(',') : ports;
    expect(mapSecurityConfig({ allowHostPorts: ports, allowHostServicePorts: ports }))
      .toMatchObject({ allowHostPorts: expected, allowHostServicePorts: expected });
  });

  it.each<[AwfFileConfig['security'], boolean | undefined]>([
    [{ securityMode: 'compat' }, true],
    [{ securityMode: 'strict' }, undefined],
    [{ securityMode: 'compat', legacySecurity: false }, false],
    [{ securityMode: 'strict', legacySecurity: true }, true],
    [undefined, undefined],
  ])('preserves legacy security precedence (%j)', (config, expected) => {
    expect(mapSecurityConfig(config)).toHaveProperty('legacySecurity', expected);
  });

  it('leaves absent nested fields undefined', () => {
    const result = mapSecurityConfig(undefined);
    expect(result).toHaveProperty('difcProxyHost', undefined);
    expect(Object.values(result).every(value => value === undefined)).toBe(true);
    expect(mapSecurityConfig({ difcProxy: {} })).toStrictEqual(result);
  });
});
