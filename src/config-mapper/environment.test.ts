import { mapEnvironmentConfig } from './environment';

describe('mapEnvironmentConfig', () => {
  it('maps the environment without collapsing false or empty exclusions', () => {
    expect(mapEnvironmentConfig({ envFile: '.env', envAll: false, excludeEnv: [] })).toStrictEqual({
      envFile: '.env',
      envAll: false,
      excludeEnv: [],
    });
  });

  it.each([undefined, {}])('keeps absent options undefined (%j)', (config) => {
    expect(mapEnvironmentConfig(config)).toStrictEqual({
      envFile: undefined,
      envAll: undefined,
      excludeEnv: undefined,
    });
  });
});
