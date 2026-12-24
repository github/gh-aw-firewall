import { readEnvFile } from '../../github-env';
import { addApiTargetDomains } from './api-target-domains';
import { applyLocalhostKeyword } from './localhost-keyword';

jest.mock('../../github-env', () => ({ readEnvFile: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
jest.mock('../../logger', () => require('../../test-helpers/mock-logger.test-utils').loggerMockFactory());

describe('applyLocalhostKeyword', () => {
  it('enables host access without replacing explicit ports or dropping the protocol', () => {
    const options = { allowHostPorts: '4567' };
    const result = applyLocalhostKeyword(options, ['http://localhost']);

    expect(options).toEqual({ enableHostAccess: true, allowHostPorts: '4567' });
    expect(result.allowedDomains).toEqual(['http://host.docker.internal']);
  });

  it('does not open development ports for an explicit gateway', () => {
    const options = {};
    applyLocalhostKeyword(options, ['host.docker.internal']);
    expect(options).toEqual({ enableHostAccess: true });
  });
});

describe('addApiTargetDomains', () => {
  const targets = (source: string) => ({
    OPENAI_ENDPOINT_OVERRIDE: `https://${source}.openai.example`,
    FOUNDRY_API_TARGET: `https://${source}.foundry.example`,
  });
  const env = Object.entries(targets('cli')).map(([key, value]) => `${key}=${value}`);

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['additional', { additionalEnv: targets('additional'), env, envFile: '.env' }],
    ['cli', { env, envFile: '.env' }],
    ['file', { envFile: '.env' }],
    ['host', {}],
  ] as const)('selects the %s source and keeps OpenAI overrides private', (source, options) => {
    jest.replaceProperty(process, 'env', targets('host'));
    jest.mocked(readEnvFile).mockReturnValue(targets('file'));
    const domains: string[] = [];
    const result = addApiTargetDomains(options, domains);

    expect(domains).toEqual([targets(source).FOUNDRY_API_TARGET]);
    expect(result.sensitiveAllowedDomains).toEqual([targets(source).OPENAI_ENDPOINT_OVERRIDE]);
  });
});
