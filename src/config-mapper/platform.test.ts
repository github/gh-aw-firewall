import { mapPlatformConfig } from './platform';

describe('mapPlatformConfig', () => {
  it.each(['github.com', 'ghes', 'ghec', 'ghec-self-hosted'] as const)('maps platform %s', (type) => {
    expect(mapPlatformConfig({ type })).toStrictEqual({ platformType: type });
  });

  it.each([undefined, {}])('keeps an absent platform undefined (%j)', (config) => {
    expect(mapPlatformConfig(config)).toStrictEqual({ platformType: undefined });
  });
});
