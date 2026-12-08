const { buildCopilotModelsRequest, getCopilotValidationProbe } = require('./providers/copilot-validation');
const { createCopilotAdapter } = require('./providers/copilot');
const { createCopilotModelsMethods } = require('./providers/copilot/models-fetch');

const context = {
  rawTarget: 'api.enterprise.githubcopilot.com',
  githubTokenAuthPrefix: 'token',
  githubToken: 'github-test',
  authToken: 'byok-test',
  integrationId: 'test-integration',
};

describe('getCopilotValidationProbe', () => {
  it.each([
    [{ oidcConfigured: true, authProvider: 'azure', authToken: undefined }, { skip: true, reason: 'OIDC auth (azure); validation via token acquisition' }],
    [{ oidcConfigured: true, authProvider: 'databricks', databricksSelected: true }, { skip: true, reason: 'OIDC auth (databricks); validation via token acquisition' }],
    [{ databricksSelected: true }, null],
    [{ authToken: undefined }, null],
    [{ githubToken: undefined }, { skip: true, reason: 'COPILOT_PROVIDER_API_KEY configured but startup validation is not supported for this auth mode' }],
    [{ rawTarget: 'byok.example.com' }, { skip: true, reason: 'Custom target byok.example.com; validation skipped' }],
  ])('preserves startup validation decision for %j', (overrides, expected) => {
    expect(getCopilotValidationProbe({ ...context, ...overrides })).toEqual(expected);
  });

  it('uses the GitHub token rather than the BYOK key for the probe', () => {
    expect(getCopilotValidationProbe(context)).toEqual({
      url: 'https://api.enterprise.githubcopilot.com/models',
      opts: {
        method: 'GET',
        headers: {
          Authorization: 'token github-test',
          'X-GitHub-Api-Version': '2026-07-01',
          'Copilot-Integration-Id': 'test-integration',
        },
      },
      modelMetadataFormat: 'copilot',
      apiVersion: '2026-07-01',
    });
  });

  it('keeps validation and model-fetch headers aligned through adapter assembly', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: context.githubToken,
      COPILOT_PROVIDER_API_KEY: context.authToken,
      COPILOT_API_TARGET: context.rawTarget,
      COPILOT_API_BASE_PATH: '/api/v1',
      COPILOT_INTEGRATION_ID: context.integrationId,
    });
    expect(adapter.getValidationProbe()).toEqual(buildCopilotModelsRequest(context));
    expect(adapter.getModelsFetchConfig()).toEqual({
      ...adapter.getValidationProbe(), cacheKey: 'copilot',
    });
  });
});

describe('buildCopilotModelsRequest', () => {
  it.each([
    ['api.githubcopilot.com', 'https://api.githubcopilot.com/models'],
    ['http://localhost:8080', 'http://localhost:8080/models'],
  ])('preserves scheme and port for %s', (rawTarget, url) => {
    const request = buildCopilotModelsRequest({ ...context, rawTarget }, { cacheKey: 'copilot' });
    expect(request.url).toBe(url);
    expect(request.cacheKey).toBe('copilot');
  });
});

describe('Copilot adapter model-fetch credentials', () => {
  const customTarget = {
    COPILOT_API_TARGET: 'http://localhost:8080',
    COPILOT_API_BASE_PATH: '/api/v1',
  };

  it('uses only the BYOK key for custom model discovery when both credentials exist', () => {
    const adapter = createCopilotAdapter({
      ...customTarget,
      COPILOT_GITHUB_TOKEN: 'github-test',
      COPILOT_PROVIDER_API_KEY: 'byok-test',
    });

    expect(adapter.getModelsFetchConfig()).toEqual({
      url: 'http://localhost:8080/api/v1/models',
      opts: { method: 'GET', headers: { Authorization: ['Bearer', 'byok-test'].join(' ') } },
      cacheKey: 'copilot',
      modelMetadataFormat: 'openai',
    });
    expect(adapter.getValidationProbe()).toEqual({
      skip: true, reason: 'Custom target http://localhost:8080; validation skipped',
    });
  });

  describe('createCopilotModelsMethods', () => {
    it('handles a root base path independently of adapter assembly', () => {
      const models = createCopilotModelsMethods({
        rawTarget: 'provider.example.com',
        basePath: '/',
        auth: { staticAuthToken: 'byok-test', apiKey: 'byok-test' },
        oidcConfigured: false,
      });
      expect(models.modelsPath).toBe('/models');
      expect(models.getModelsFetchConfig()).toEqual({
        url: 'https://provider.example.com/models',
        opts: { method: 'GET', headers: { Authorization: ['Bearer', 'byok-test'].join(' ') } },
        cacheKey: 'copilot',
        modelMetadataFormat: 'openai',
      });
      expect(models.getValidationProbe()).toEqual({
        skip: true, reason: 'COPILOT_PROVIDER_API_KEY configured but startup validation is not supported for this auth mode',
      });
    });
  });

  it('never falls back to the GitHub token for custom model discovery', () => {
    const adapter = createCopilotAdapter({ ...customTarget, COPILOT_GITHUB_TOKEN: 'github-test' });
    expect(adapter.getModelsFetchConfig()).toBeNull();
  });

  it('skips GitHub catalog discovery when only a BYOK key is configured', () => {
    const adapter = createCopilotAdapter({ COPILOT_PROVIDER_API_KEY: 'byok-test' });
    expect(adapter.getModelsFetchConfig()).toBeNull();
    expect(adapter.getValidationProbe()).toEqual({
      skip: true, reason: 'COPILOT_PROVIDER_API_KEY configured but startup validation is not supported for this auth mode',
    });
  });

  it('skips Azure OIDC model discovery and validation while the token is pending', () => {
    const adapter = createCopilotAdapter({
      AWF_AUTH_TYPE: 'github-oidc',
      AWF_AUTH_PROVIDER: 'azure',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'http://localhost/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-token',
      AWF_AUTH_AZURE_TENANT_ID: 'test-tenant',
      AWF_AUTH_AZURE_CLIENT_ID: 'test-client',
      COPILOT_API_TARGET: 'resource.openai.azure.com',
    });
    try {
      expect(adapter.getOidcProvider()).not.toBeNull();
      expect(adapter.getModelsFetchConfig()).toBeNull();
      expect(adapter.getValidationProbe()).toEqual({
        skip: true, reason: 'OIDC auth (azure); validation via token acquisition',
      });
    } finally {
      adapter.getOidcProvider()?.shutdown();
    }
  });

  it('fetches Databricks models only after OIDC is ready, using OIDC headers', () => {
    const strategy = require('./providers/cloud-oidc-init');
    let ready = false;
    const oidcProvider = { isReady: () => ready };
    const resolveHeaders = jest.fn(() => ({ Authorization: ['Bearer', 'oidc-test'].join(' ') }));
    const spy = jest.spyOn(strategy, 'createProviderOidcHeaderStrategy').mockReturnValue({
      authProvider: 'databricks',
      oidcProvider,
      oidcConfigured: true,
      resolveHeaders,
      runtimeMethods: { isEnabled: () => ready },
    });
    try {
      const adapter = createCopilotAdapter({
        AWF_AUTH_TYPE: 'github-oidc',
        AWF_AUTH_PROVIDER: 'databricks',
        COPILOT_API_TARGET: 'workspace.example.com',
        COPILOT_API_BASE_PATH: '/serving-endpoints',
        COPILOT_GITHUB_TOKEN: 'github-test',
        COPILOT_PROVIDER_API_KEY: 'byok-test',
      });
      expect(adapter.getModelsFetchConfig()).toBeNull();
      expect(resolveHeaders).not.toHaveBeenCalled();
      expect(adapter.getValidationProbe()).toEqual({
        skip: true, reason: 'OIDC auth (databricks); validation via token acquisition',
      });
      ready = true;
      expect(adapter.getModelsFetchConfig()).toEqual({
        url: 'https://workspace.example.com/serving-endpoints/models',
        opts: { method: 'GET', headers: { Authorization: ['Bearer', 'oidc-test'].join(' ') } },
        cacheKey: 'copilot',
        modelMetadataFormat: 'openai',
      });
    } finally {
      spy.mockRestore();
    }
  });
});
