'use strict';

const {
  CLOUD_OIDC_DENIED_HOSTS,
  isCloudOidcTargetAllowed,
} = require('./cloud-oidc-target');

describe('cloud OIDC denied hosts', () => {
  it.each([
    'api.openai.com',
    'api.anthropic.com',
    'githubcopilot.com',
  ])('includes %s in the first-party denylist', hostname => {
    expect(CLOUD_OIDC_DENIED_HOSTS.has(hostname)).toBe(true);
    expect(isCloudOidcTargetAllowed(hostname)).toBe(false);
  });

  it.each([
    'api.enterprise.githubcopilot.com',
    'copilot-api.acme.ghe.com',
    '',
    undefined,
  ])('rejects unsafe or invalid target %p', targetHost => {
    expect(isCloudOidcTargetAllowed(targetHost)).toBe(false);
  });

  it('allows a configured non-denied cloud target', () => {
    expect(isCloudOidcTargetAllowed('my-resource.openai.azure.com')).toBe(true);
  });
});
