'use strict';

const { initializeOidcProviders } = require('./startup-oidc');

test('initializes both provider types and logs failures without rejecting startup', async () => {
  const oidc = { initialize: jest.fn().mockRejectedValue(new Error('oidc failed')) };
  const aws = { initialize: jest.fn().mockRejectedValue(new Error('aws failed')) };
  const logRequest = jest.fn();
  const promises = initializeOidcProviders([
    { name: 'provider', getOidcProvider: () => oidc, getAwsOidcProvider: () => aws },
    { name: 'missing' },
    { name: 'empty', getOidcProvider: () => null, getAwsOidcProvider: () => null },
  ], logRequest);

  expect(promises).toHaveLength(2);
  await expect(Promise.all(promises)).resolves.toEqual([undefined, undefined]);
  expect(oidc.initialize).toHaveBeenCalledTimes(1);
  expect(aws.initialize).toHaveBeenCalledTimes(1);
  expect(logRequest).toHaveBeenCalledWith('error', 'oidc_startup_failed', {
    adapter: 'provider', error: 'Error: oidc failed',
  });
  expect(logRequest).toHaveBeenCalledWith('error', 'oidc_startup_failed', {
    adapter: 'provider', provider: 'aws', error: 'Error: aws failed',
  });
});
