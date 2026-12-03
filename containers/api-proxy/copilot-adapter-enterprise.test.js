const { createCopilotAdapter } = require('./providers/copilot');

const bearerByokKey = ['Bearer', 'sk-byok-key'].join(' ');
const bearerStandardToken = ['Bearer', 'ghu_standard_token_123'].join(' ');
const bearerCustomToken = ['Bearer', 'ghu_standard_token_123'].join(' ');
const bearerGithubComOverrideToken = ['Bearer', 'ghu_token_123'].join(' ');
const bearerGhecToken = ['Bearer', 'ghu_ghec_token_123'].join(' ');

describe('createCopilotAdapter — GHE enterprise auth format', () => {
  const fakeReq = { url: '/v1/chat/completions', method: 'POST', headers: {} };
  const fakeModelsReq = { url: '/models', method: 'GET', headers: {} };

  it('uses "token" prefix for GHES target (api.enterprise.githubcopilot.com)', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_enterprise_token_123',
      GITHUB_SERVER_URL: 'https://ghes.example.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_enterprise_token_123');
  });

  it('uses "token" prefix for /models on GHES target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_enterprise_token_123',
      GITHUB_SERVER_URL: 'https://ghes.example.com',
    });
    const headers = adapter.getAuthHeaders(fakeModelsReq);
    expect(headers['Authorization']).toBe('token ghu_enterprise_token_123');
  });

  it('uses "Bearer" prefix for BYOK key even on GHES target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_enterprise_token_123',
      COPILOT_PROVIDER_API_KEY: 'sk-byok-key',
      GITHUB_SERVER_URL: 'https://ghes.example.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe(bearerByokKey);
  });

  it('uses "token" prefix for /models on GHES even when BYOK key is configured', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_enterprise_token_123',
      COPILOT_PROVIDER_API_KEY: 'sk-byok-key',
      GITHUB_SERVER_URL: 'https://ghes.example.com',
    });
    const headers = adapter.getAuthHeaders(fakeModelsReq);
    expect(headers['Authorization']).toBe('token ghu_enterprise_token_123');
  });

  it('uses "Bearer" prefix for standard api.githubcopilot.com target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_standard_token_123',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe(bearerStandardToken);
  });

  it('uses "Bearer" prefix for a derived GHEC data-residency target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_ghec_token_123',
      GITHUB_SERVER_URL: 'https://mycompany.ghe.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe(bearerGhecToken);
  });

  it('uses "Bearer" prefix for /models on a derived GHEC data-residency target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_ghec_token_123',
      GITHUB_SERVER_URL: 'https://mycompany.ghe.com',
    });
    const headers = adapter.getAuthHeaders(fakeModelsReq);
    expect(headers['Authorization']).toBe(bearerGhecToken);
  });

  it('uses "Bearer" prefix for a GHEC target when AWF_PLATFORM_TYPE=ghec', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_ghec_token_123',
      AWF_PLATFORM_TYPE: 'ghec',
      GITHUB_SERVER_URL: 'https://mycompany.ghe.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe(bearerGhecToken);
  });

  it('strips "token " prefix from COPILOT_GITHUB_TOKEN before re-prefixing for GHES', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'token ghu_enterprise_token_123',
      GITHUB_SERVER_URL: 'https://ghes.example.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_enterprise_token_123');
    expect(headers['Authorization']).not.toContain('token token');
  });

  it('uses "token" prefix when COPILOT_API_TARGET overrides target but GITHUB_SERVER_URL indicates GHES', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_enterprise_token_123',
      COPILOT_API_TARGET: 'custom-copilot-proxy.internal.example.com',
      GITHUB_SERVER_URL: 'https://ghes.example.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_enterprise_token_123');
  });

  it('uses "token" prefix for /models when COPILOT_API_TARGET overrides target on GHES', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_enterprise_token_123',
      COPILOT_API_TARGET: 'custom-copilot-proxy.internal.example.com',
      GITHUB_SERVER_URL: 'https://ghes.example.com',
    });
    const headers = adapter.getAuthHeaders(fakeModelsReq);
    expect(headers['Authorization']).toBe('token ghu_enterprise_token_123');
  });

  it('uses "Bearer" when COPILOT_API_TARGET is custom but GITHUB_SERVER_URL is github.com', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_standard_token_123',
      COPILOT_API_TARGET: 'custom-proxy.example.com',
      GITHUB_SERVER_URL: 'https://github.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe(bearerCustomToken);
  });

  it('uses "token" prefix when AWF_PLATFORM_TYPE=ghes is set explicitly', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_enterprise_token_123',
      COPILOT_API_TARGET: 'custom-proxy.example.com',
      AWF_PLATFORM_TYPE: 'ghes',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_enterprise_token_123');
  });

  it('uses "token" when auto-derived target is api.enterprise even with AWF_PLATFORM_TYPE=github.com', () => {
    // With GITHUB_SERVER_URL pointing to a non-ghe.com host, deriveCopilotApiTarget
    // auto-derives to api.enterprise.githubcopilot.com — a catalog endpoint that
    // always requires the 'token' prefix. AWF_PLATFORM_TYPE cannot override catalog
    // endpoints (it only overrides the GHES heuristic for custom/unknown targets).
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_token_123',
      AWF_PLATFORM_TYPE: 'github.com',
      GITHUB_SERVER_URL: 'https://ghes.mycompany.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_token_123');
  });

  it('uses "Bearer" when AWF_PLATFORM_TYPE=github.com overrides GHES heuristic for a custom proxy', () => {
    // AWF_PLATFORM_TYPE=github.com does suppress the 'token' prefix for
    // custom/unknown targets (not catalog endpoints), e.g. a custom proxy host.
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_token_123',
      COPILOT_API_TARGET: 'custom-proxy.internal',
      AWF_PLATFORM_TYPE: 'github.com',
      GITHUB_SERVER_URL: 'https://ghes.mycompany.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe(bearerGithubComOverrideToken);
  });
});

describe('createCopilotAdapter — Copilot Business auth format', () => {
  // Preserve the legacy scheme for user tokens on Business hosts (github/gh-aw#38575).
  const fakeReq = { url: '/v1/chat/completions', method: 'POST', headers: {} };
  const fakeModelsReq = { url: '/models', method: 'GET', headers: {} };

  it('uses "token" prefix for the Business target (api.business.githubcopilot.com)', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_business_token_123',
      COPILOT_API_TARGET: 'api.business.githubcopilot.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_business_token_123');
  });

  it('uses "token" prefix for the Business target even on a *.ghe.com server', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_business_token_123',
      COPILOT_API_TARGET: 'api.business.githubcopilot.com',
      GITHUB_SERVER_URL: 'https://mycompany.ghe.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_business_token_123');
  });

  it('uses "token" prefix for /models on the Business target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_business_token_123',
      COPILOT_API_TARGET: 'api.business.githubcopilot.com',
    });
    const headers = adapter.getAuthHeaders(fakeModelsReq);
    expect(headers['Authorization']).toBe('token ghu_business_token_123');
  });

  it('uses the Bearer scheme for the Actions job token on Business inference and /models', () => {
    const jobToken = 'ghs_test_installation';
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: jobToken,
      COPILOT_API_TARGET: 'api.business.githubcopilot.com',
    });
    const expectedAuthorization = ['Bearer', jobToken].join(' ');
    expect(adapter.getAuthHeaders(fakeReq)['Authorization']).toBe(expectedAuthorization);
    expect(adapter.getAuthHeaders(fakeModelsReq)['Authorization']).toBe(expectedAuthorization);
  });

  it('uses ****** fine-grained PAT for inference and /models on a GHEC target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'github_pat_fine_grained',
      COPILOT_API_TARGET: 'copilot-api.myorg.ghe.com',
    });
    expect(adapter.getAuthHeaders(fakeReq)['Authorization']).toBe(['Bearer', 'github_pat_fine_grained'].join(' '));
    const modelHeaders = adapter.getAuthHeaders(fakeModelsReq);
    expect(modelHeaders['Authorization']).toBe(['Bearer', 'github_pat_fine_grained'].join(' '));
    expect(modelHeaders['X-GitHub-Api-Version']).toBe('2026-07-01');
  });

  it('treats a canonical GHEC target as GitHub-hosted for startup model discovery', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'github_pat_fine_grained',
      COPILOT_API_TARGET: 'copilot-api.myorg.ghe.com',
      GITHUB_COPILOT_INTEGRATION_ID: 'copilot-developer-cli',
    });
    const config = adapter.getModelsFetchConfig();
    expect(config.url).toBe('https://copilot-api.myorg.ghe.com/models');
    expect(config.opts.headers).toEqual(expect.objectContaining({
      'Authorization': ['Bearer', 'github_pat_fine_grained'].join(' '),
      'X-GitHub-Api-Version': '2026-07-01',
      'Copilot-Integration-Id': 'copilot-developer-cli',
    }));
    expect(adapter.getReflectionInfo()).toEqual(expect.objectContaining({
      credential_kind: 'fine_grained_pat',
      selected_scheme: 'Bearer',
      inference_credential_source: 'github_token',
      inference_selected_scheme: 'Bearer',
      integration_id_source: 'github_copilot_integration_id',
    }));
  });

  it('prefers COPILOT_INTEGRATION_ID over GITHUB_COPILOT_INTEGRATION_ID', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'github_pat_fine_grained',
      COPILOT_API_TARGET: 'copilot-api.myorg.ghe.com',
      COPILOT_INTEGRATION_ID: 'copilot-developer-cli',
      GITHUB_COPILOT_INTEGRATION_ID: 'fallback-integration',
    });
    expect(adapter.getAuthHeaders(fakeReq)['Copilot-Integration-Id']).toBe('copilot-developer-cli');
    expect(adapter.getReflectionInfo().integration_id_source).toBe('copilot_integration_id');
  });

  it('ignores the legacy placeholder and uses the GitHub PAT for inference', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'github_pat_fine_grained',
      COPILOT_PROVIDER_API_KEY: 'placeholder-token-for-credential-isolation',
      COPILOT_API_TARGET: 'copilot-api.myorg.ghe.com',
    });
    expect(adapter.getAuthHeaders(fakeReq)['Authorization']).toBe(['Bearer', 'github_pat_fine_grained'].join(' '));
  });

  it('uses "Bearer" prefix for a BYOK key even on the Business target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_business_token_123',
      COPILOT_PROVIDER_API_KEY: 'sk-byok-key',
      COPILOT_API_TARGET: 'api.business.githubcopilot.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe(['Bearer', 'sk-byok-key'].join(' '));
  });

  it('strips an accidental "token " prefix before re-prefixing for the Business target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'token ghu_business_token_123',
      COPILOT_API_TARGET: 'api.business.githubcopilot.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_business_token_123');
    expect(headers['Authorization']).not.toContain('token token');
  });

  it('uses "token" prefix for Business target when AWF_PLATFORM_TYPE=ghec is set (regression #5871)', () => {
    // Regression: gh-aw automatically sets AWF_PLATFORM_TYPE=ghec on *.ghe.com
    // runners. Previously this caused the 'token' prefix to be suppressed for
    // COPILOT_API_TARGET=api.business.githubcopilot.com, yielding
    // "400 bad request: Authorization header is badly formatted".
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_business_token_123',
      COPILOT_API_TARGET: 'api.business.githubcopilot.com',
      AWF_PLATFORM_TYPE: 'ghec',
      GITHUB_SERVER_URL: 'https://myorg.ghe.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_business_token_123');
  });

  it('ignores offline-mode dummy BYOK sentinel and still uses GitHub token format on Business target', () => {
    const adapter = createCopilotAdapter({
      COPILOT_GITHUB_TOKEN: 'ghu_business_token_123',
      COPILOT_PROVIDER_API_KEY: 'dummy-byok-key-for-offline-mode',
      COPILOT_API_TARGET: 'api.business.githubcopilot.com',
      AWF_PLATFORM_TYPE: 'ghec',
      GITHUB_SERVER_URL: 'https://myorg.ghe.com',
    });
    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe('token ghu_business_token_123');
  });
});

describe('createCopilotAdapter — Azure OIDC (Entra) getAuthHeaders', () => {
  const fakeReq = { url: '/v1/chat/completions', method: 'POST', headers: {} };

  it('exposes an Azure OIDC provider when AWF_AUTH_TYPE=github-oidc + AWF_AUTH_PROVIDER=azure', () => {
    const adapter = createCopilotAdapter({
      COPILOT_API_TARGET: 'aoai.example.com',
      AWF_AUTH_TYPE: 'github-oidc',
      AWF_AUTH_PROVIDER: 'azure',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'http://localhost/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-token',
      AWF_AUTH_AZURE_TENANT_ID: 'tenant-uuid',
      AWF_AUTH_AZURE_CLIENT_ID: 'client-uuid',
      COPILOT_PROVIDER_BASE_URL: 'https://aoai.example.com/openai',
    });

    const provider = adapter.getOidcProvider();
    expect(provider).toBeTruthy();
    expect(adapter.getAwsOidcProvider()).toBeNull();
    provider.shutdown();
  });

  it('injects Bearer-prefixed OIDC token in getAuthHeaders when OIDC token is available', () => {
    const adapter = createCopilotAdapter({
      COPILOT_API_TARGET: 'aoai.example.com',
      AWF_AUTH_TYPE: 'github-oidc',
      AWF_AUTH_PROVIDER: 'azure',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'http://localhost/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-token',
      AWF_AUTH_AZURE_TENANT_ID: 'tenant-uuid',
      AWF_AUTH_AZURE_CLIENT_ID: 'client-uuid',
      COPILOT_PROVIDER_BASE_URL: 'https://aoai.example.com/openai',
    });

    const provider = adapter.getOidcProvider();
    provider._cachedToken = 'aad-access-token';
    provider._expiresAt = Math.floor(Date.now() / 1000) + 600;

    const headers = adapter.getAuthHeaders(fakeReq);
    expect(headers['Authorization']).toBe(['Bearer', 'aad-access-token'].join(' '));
    expect(headers['Copilot-Integration-Id']).toBe('agentic-workflows');

    provider.shutdown();
  });

  it('returns empty headers when Azure OIDC token has not yet been acquired', () => {
    const adapter = createCopilotAdapter({
      COPILOT_API_TARGET: 'aoai.example.com',
      AWF_AUTH_TYPE: 'github-oidc',
      AWF_AUTH_PROVIDER: 'azure',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'http://localhost/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-token',
      AWF_AUTH_AZURE_TENANT_ID: 'tenant-uuid',
      AWF_AUTH_AZURE_CLIENT_ID: 'client-uuid',
      COPILOT_PROVIDER_BASE_URL: 'https://aoai.example.com/openai',
    });

    expect(adapter.getAuthHeaders(fakeReq)).toEqual({});
    adapter.getOidcProvider().shutdown();
  });

  it('isEnabled returns false until OIDC provider is ready', () => {
    const adapter = createCopilotAdapter({
      COPILOT_API_TARGET: 'aoai.example.com',
      AWF_AUTH_TYPE: 'github-oidc',
      AWF_AUTH_PROVIDER: 'azure',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'http://localhost/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-token',
      AWF_AUTH_AZURE_TENANT_ID: 'tenant-uuid',
      AWF_AUTH_AZURE_CLIENT_ID: 'client-uuid',
      COPILOT_PROVIDER_BASE_URL: 'https://aoai.example.com/openai',
    });
    expect(adapter.isEnabled()).toBe(false);

    const provider = adapter.getOidcProvider();
    provider._cachedToken = 'aad-access-token';
    provider._expiresAt = Math.floor(Date.now() / 1000) + 600;
    expect(adapter.isEnabled()).toBe(true);

    provider.shutdown();
  });

  it('unconfigured-response surfaces the OIDC-specific error message before token is ready', () => {
    const adapter = createCopilotAdapter({
      COPILOT_API_TARGET: 'aoai.example.com',
      AWF_AUTH_TYPE: 'github-oidc',
      AWF_AUTH_PROVIDER: 'azure',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'http://localhost/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-token',
      AWF_AUTH_AZURE_TENANT_ID: 'tenant-uuid',
      AWF_AUTH_AZURE_CLIENT_ID: 'client-uuid',
      COPILOT_PROVIDER_BASE_URL: 'https://aoai.example.com/openai',
    });
    const resp = adapter.getUnconfiguredResponse();
    const body = typeof resp.body === 'string' ? JSON.parse(resp.body) : resp.body;
    expect(body.error.message).toMatch(/OIDC token \(azure\) unavailable/);
    // A pending OIDC token is genuinely transient, so this stays retryable.
    expect(resp.statusCode).toBe(503);
    expect(body.error.retryable).toBe(true);

    adapter.getOidcProvider().shutdown();
  });

  it('does not construct an OIDC provider when AWF_AUTH_TYPE is unset', () => {
    const adapter = createCopilotAdapter({
      COPILOT_PROVIDER_API_KEY: 'sk-or-v1-abc123',
    });
    expect(adapter.getOidcProvider()).toBeNull();
    expect(adapter.getAwsOidcProvider()).toBeNull();
  });

  it('static COPILOT_PROVIDER_API_KEY takes precedence over OIDC', () => {
    const adapter = createCopilotAdapter({
      COPILOT_API_TARGET: 'aoai.example.com',
      AWF_AUTH_TYPE: 'github-oidc',
      AWF_AUTH_PROVIDER: 'azure',
      ACTIONS_ID_TOKEN_REQUEST_URL: 'http://localhost/token',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-token',
      AWF_AUTH_AZURE_TENANT_ID: 'tenant-uuid',
      AWF_AUTH_AZURE_CLIENT_ID: 'client-uuid',
      COPILOT_PROVIDER_API_KEY: 'sk-or-v1-abc123',
    });
    expect(adapter.getOidcProvider()).toBeNull();
    const headers = adapter.getAuthHeaders({ url: '/v1/chat/completions', method: 'POST', headers: {} });
    expect(headers['Authorization']).toBe(['Bearer', 'sk-or-v1-abc123'].join(' '));
  });
});
