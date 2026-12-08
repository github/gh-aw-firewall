'use strict';

const { decideCloudOidcPermit } = require('./cloud-oidc-permit');

const baseDecision = {
  env: {},
  authProvider: 'azure',
  allowCloudOidc: true,
  targetHost: 'my-resource.openai.azure.com',
  adapterName: 'openai',
};

describe('decideCloudOidcPermit', () => {
  it('permits a selected, non-denied cloud target', () => {
    expect(decideCloudOidcPermit(baseDecision)).toEqual({
      permitted: true,
      logEvent: null,
    });
  });

  it('returns one not-bound event when the adapter is not explicitly bound', () => {
    const decision = decideCloudOidcPermit({
      ...baseDecision,
      allowCloudOidc: false,
    });

    expect(decision.permitted).toBe(false);
    expect(decision.logEvent).toMatchObject({
      level: 'info',
      event: 'cloud_oidc_not_bound',
      details: { adapter: 'openai' },
    });
  });

  it('refuses a first-party target before checking selected origins', () => {
    const decision = decideCloudOidcPermit({
      ...baseDecision,
      targetHost: 'api.openai.com',
    });

    expect(decision.permitted).toBe(false);
    expect(decision.logEvent).toMatchObject({
      level: 'warn',
      event: 'cloud_oidc_target_refused',
    });
  });

  it('refuses an origin that differs from the configured target', () => {
    const decision = decideCloudOidcPermit({
      ...baseDecision,
      env: { OPENAI_API_TARGET: 'https://other.example.com' },
    });

    expect(decision.permitted).toBe(false);
    expect(decision.logEvent.event).toBe('cloud_oidc_not_bound');
  });

  it('requires an explicit matching workspace origin for Databricks', () => {
    const decision = decideCloudOidcPermit({
      ...baseDecision,
      authProvider: 'databricks',
      env: { OPENAI_API_TARGET: 'my-resource.openai.azure.com' },
      databricksConfig: { host: 'workspace.cloud.databricks.com' },
      targetHost: 'my-resource.openai.azure.com',
    });

    expect(decision.permitted).toBe(false);
    expect(decision.logEvent).toMatchObject({
      level: 'warn',
      event: 'cloud_oidc_target_refused',
      details: { message: 'Databricks OIDC requires an explicit target matching the workspace origin' },
    });
  });

  it('permits Databricks only when the explicit target and workspace origin match', () => {
    expect(decideCloudOidcPermit({
      ...baseDecision,
      authProvider: 'databricks',
      env: { OPENAI_API_TARGET: 'workspace.cloud.databricks.com' },
      databricksConfig: { host: 'https://workspace.cloud.databricks.com' },
      targetHost: 'workspace.cloud.databricks.com',
    })).toEqual({ permitted: true, logEvent: null });
  });
});
