import { parseDifcProxyHost } from './host-env';

jest.mock('./docker-host', () => ({}));
jest.mock('./host-identity', () => ({}));

describe('parseDifcProxyHost edge cases', () => {
  it.each([
    ['host.example:1', { host: 'host.example', port: '1' }],
    ['host.example:65535', { host: 'host.example', port: '65535' }],
    ['https://[2001:db8::1]:443', { host: '2001:db8::1', port: '443' }],
    ['[::1]', { host: '::1', port: '18443' }],
  ])('parses %s', (input, expected) => {
    expect(parseDifcProxyHost(input)).toEqual(expected);
  });

  it.each([
    'host.example:65536',
    'host.example:-1',
    '[2001:db8::1',
    'host.example:12x',
  ])('rejects malformed proxy authority %s', (input) => {
    expect(() => parseDifcProxyHost(input)).toThrow(/Invalid --difc-proxy-host/);
  });
});
