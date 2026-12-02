const {
  _testing: {
    resolveCopilotAuthToken,
    resolveApiKey,
    stripBearerPrefix,
    classifyGithubServerHost,
    isGhesInstance,
    getGitHubTokenAuthPrefix,
    copilotTargetRequiresGitHubTokenPrefix,
  },
} = require('./providers/copilot-auth');
const {
  _testing: {
    buildCopilotAuthErrorMessage,
  },
} = require('./upstream-response');
const {
  _testing: {
    COPILOT_PLACEHOLDER_TOKEN,
  },
} = require('./providers/copilot-byok');

const bearerSkToken = ['Bearer', 'sk-or-v1-abc'].join(' ');
const bearerByokToken = ['Bearer', 'sk-byok-key'].join(' ');
const bearerGithubToken = ['Bearer', 'gho_abc123'].join(' ');
const { resolveCopilotCredentials } = require('./providers/copilot-auth');

describe('resolveCopilotCredentials', () => {
  it.each([
    [{}, undefined, 'none', 'none', 'token'],
    [{ COPILOT_GITHUB_TOKEN: ' token github-test ' }, 'github-test', 'github_token', 'github_token', 'token'],
    [{ COPILOT_GITHUB_TOKEN: 'github_pat_test' }, 'github_pat_test', 'github_token', 'fine_grained_pat', 'Bearer'],
    [{ COPILOT_PROVIDER_API_KEY: ` ${['Bearer', 'byok-test'].join(' ')} `, COPILOT_GITHUB_TOKEN: 'github-test' }, 'byok-test', 'provider_api_key', 'byok', 'Bearer'],
    [{ COPILOT_PROVIDER_API_KEY: COPILOT_PLACEHOLDER_TOKEN, COPILOT_GITHUB_TOKEN: 'github-test' }, 'github-test', 'github_token', 'github_token', 'token'],
    [{ COPILOT_PROVIDER_API_KEY: 'dummy-byok-key-for-offline-mode', COPILOT_GITHUB_TOKEN: 'github-test' }, 'github-test', 'github_token', 'github_token', 'token'],
    [{ COPILOT_PROVIDER_API_KEY: 'placeholder-token-for-credential-isolation', COPILOT_GITHUB_TOKEN: 'github-test' }, 'github-test', 'github_token', 'github_token', 'token'],
  ])('preserves credential precedence and enterprise auth metadata for %j', (env, token, source, kind, prefix) => {
    const result = resolveCopilotCredentials(env, 'api.enterprise.githubcopilot.com');
    expect(result.staticAuthToken).toBe(token);
    expect(result.inferenceCredentialSource).toBe(source);
    expect(result.authPrefix).toBe(prefix);
    expect(result.reflectionExtra).toEqual({
      credential_kind: kind,
      selected_scheme: prefix,
      inference_credential_source: source,
      inference_selected_scheme: prefix,
      integration_id_source: 'default',
    });
  });

  it.each([
    [{}, 'agentic-workflows', 'default'],
    [{ COPILOT_INTEGRATION_ID: ' preferred ', GITHUB_COPILOT_INTEGRATION_ID: 'fallback' }, 'preferred', 'copilot_integration_id'],
    [{ COPILOT_INTEGRATION_ID: ' ', GITHUB_COPILOT_INTEGRATION_ID: ' fallback ' }, 'fallback', 'github_copilot_integration_id'],
  ])('preserves integration ID selection for %j', (env, integrationId, integrationIdSource) => {
    expect(resolveCopilotCredentials(env, 'api.githubcopilot.com')).toEqual(expect.objectContaining({
      integrationId, integrationIdSource,
    }));
  });

  it.each([
    [{}, false, false, false],
    [{ COPILOT_API_TARGET: 'https://byok.example.com' }, false, true, false],
    [{ COPILOT_API_TARGET: 'https://' }, false, false, false],
    [{ COPILOT_GITHUB_TOKEN: 'github-test' }, false, false, true],
    [{ AWF_AUTH_TYPE: ' GITHUB-OIDC ', AWF_AUTH_PROVIDER: ' Databricks ', COPILOT_API_TARGET: 'https://workspace.example.com', COPILOT_GITHUB_TOKEN: 'github-test' }, true, true, false],
    [{ AWF_AUTH_TYPE: 'github-oidc', AWF_AUTH_PROVIDER: 'databricks', COPILOT_API_TARGET: ' ' }, false, false, false],
  ])('preserves OIDC selection and explicit-target gating for %j', (env, databricksSelected, allowCloudOidc, skipWhen) => {
    const result = resolveCopilotCredentials(env, 'api.githubcopilot.com');
    expect(result.databricksSelected).toBe(databricksSelected);
    expect(result.oidcAuthOptions).toEqual({
      staticAuthToken: result.staticAuthToken,
      skipWhen,
      allowCloudOidc,
      targetHost: 'api.githubcopilot.com',
      adapterName: 'copilot',
    });
  });
});

describe('stripBearerPrefix', () => {
  it('strips "Bearer " prefix from a token value', () => {
    expect(stripBearerPrefix(bearerSkToken)).toBe('sk-or-v1-abc');
  });

  it('strips "Bearer " prefix case-insensitively', () => {
    expect(stripBearerPrefix('bearer sk-or-v1-abc')).toBe('sk-or-v1-abc');
    expect(stripBearerPrefix('BEARER sk-or-v1-abc')).toBe('sk-or-v1-abc');
  });

  it('strips "token " prefix case-insensitively', () => {
    expect(stripBearerPrefix('token sk-or-v1-abc')).toBe('sk-or-v1-abc');
    expect(stripBearerPrefix('TOKEN sk-or-v1-abc')).toBe('sk-or-v1-abc');
  });

  it('strips leading whitespace before "Bearer "', () => {
    expect(stripBearerPrefix(`  ${bearerSkToken}`)).toBe('sk-or-v1-abc');
  });

  it('returns value unchanged when no "Bearer " prefix is present', () => {
    expect(stripBearerPrefix('sk-or-v1-abc')).toBe('sk-or-v1-abc');
    expect(stripBearerPrefix('gho_abc123')).toBe('gho_abc123');
  });

  it('does not strip "Bearer" without a following space', () => {
    expect(stripBearerPrefix('BearerToken123')).toBe('BearerToken123');
  });

  it('returns undefined when value is only "Bearer " (nothing after prefix)', () => {
    expect(stripBearerPrefix('Bearer ')).toBeUndefined();
    expect(stripBearerPrefix('Bearer   ')).toBeUndefined();
  });

  it('returns undefined for empty or whitespace-only input', () => {
    expect(stripBearerPrefix('')).toBeUndefined();
    expect(stripBearerPrefix('   ')).toBeUndefined();
    expect(stripBearerPrefix(undefined)).toBeUndefined();
  });

  it('trims surrounding whitespace from the token', () => {
    expect(stripBearerPrefix('  sk-or-v1-abc  ')).toBe('sk-or-v1-abc');
  });
});

describe('resolveCopilotAuthToken', () => {
  it('should return COPILOT_GITHUB_TOKEN when only it is set', () => {
    expect(resolveCopilotAuthToken({ COPILOT_GITHUB_TOKEN: 'gho_abc123' })).toBe('gho_abc123');
  });

  it('should return COPILOT_PROVIDER_API_KEY when only it is set', () => {
    expect(resolveCopilotAuthToken({ COPILOT_PROVIDER_API_KEY: 'sk-byok-key' })).toBe('sk-byok-key');
  });

  it('should prefer COPILOT_PROVIDER_API_KEY over COPILOT_GITHUB_TOKEN when both are set', () => {
    expect(resolveCopilotAuthToken({
      COPILOT_GITHUB_TOKEN: 'gho_abc123',
      COPILOT_PROVIDER_API_KEY: 'sk-byok-key',
    })).toBe('sk-byok-key');
  });

  it('should return undefined when neither is set', () => {
    expect(resolveCopilotAuthToken({})).toBeUndefined();
  });

  it('should return undefined for empty strings', () => {
    expect(resolveCopilotAuthToken({ COPILOT_GITHUB_TOKEN: '', COPILOT_PROVIDER_API_KEY: '' })).toBeUndefined();
  });

  it('should return undefined for whitespace-only values', () => {
    expect(resolveCopilotAuthToken({ COPILOT_GITHUB_TOKEN: '  ', COPILOT_PROVIDER_API_KEY: '  \n' })).toBeUndefined();
  });

  it('should trim whitespace from token values', () => {
    expect(resolveCopilotAuthToken({ COPILOT_PROVIDER_API_KEY: '  sk-byok-key  ' })).toBe('sk-byok-key');
  });

  it('should use COPILOT_PROVIDER_API_KEY when COPILOT_GITHUB_TOKEN is whitespace-only', () => {
    expect(resolveCopilotAuthToken({
      COPILOT_GITHUB_TOKEN: '  ',
      COPILOT_PROVIDER_API_KEY: 'sk-byok-key',
    })).toBe('sk-byok-key');
  });

  it('should fall back to COPILOT_GITHUB_TOKEN when COPILOT_PROVIDER_API_KEY is whitespace-only', () => {
    expect(resolveCopilotAuthToken({
      COPILOT_GITHUB_TOKEN: 'gho_abc123',
      COPILOT_PROVIDER_API_KEY: '  ',
    })).toBe('gho_abc123');
  });

  it('strips "Bearer " prefix from COPILOT_PROVIDER_API_KEY when resolving', () => {
    expect(resolveCopilotAuthToken({ COPILOT_PROVIDER_API_KEY: bearerSkToken })).toBe('sk-or-v1-abc');
  });

  it('strips "Bearer " prefix from COPILOT_GITHUB_TOKEN when resolving', () => {
    expect(resolveCopilotAuthToken({ COPILOT_GITHUB_TOKEN: bearerGithubToken })).toBe('gho_abc123');
  });

  it('prefers stripped COPILOT_PROVIDER_API_KEY over stripped COPILOT_GITHUB_TOKEN', () => {
    expect(resolveCopilotAuthToken({
      COPILOT_GITHUB_TOKEN: bearerGithubToken,
      COPILOT_PROVIDER_API_KEY: bearerByokToken,
    })).toBe('sk-byok-key');
  });

  it('treats AWF placeholder COPILOT_PROVIDER_API_KEY as absent when no COPILOT_GITHUB_TOKEN is set', () => {
    expect(resolveCopilotAuthToken({ COPILOT_PROVIDER_API_KEY: COPILOT_PLACEHOLDER_TOKEN })).toBeUndefined();
  });

  it('uses COPILOT_GITHUB_TOKEN when COPILOT_PROVIDER_API_KEY is the AWF placeholder', () => {
    expect(resolveCopilotAuthToken({
      COPILOT_GITHUB_TOKEN: 'gho_real_token',
      COPILOT_PROVIDER_API_KEY: COPILOT_PLACEHOLDER_TOKEN,
    })).toBe('gho_real_token');
  });

  it('uses COPILOT_GITHUB_TOKEN when COPILOT_PROVIDER_API_KEY is the offline-mode dummy sentinel', () => {
    expect(resolveCopilotAuthToken({
      COPILOT_GITHUB_TOKEN: 'gho_real_token',
      COPILOT_PROVIDER_API_KEY: 'dummy-byok-key-for-offline-mode',
    })).toBe('gho_real_token');
  });

  it('uses COPILOT_GITHUB_TOKEN when COPILOT_PROVIDER_API_KEY is the legacy placeholder', () => {
    expect(resolveCopilotAuthToken({
      COPILOT_GITHUB_TOKEN: 'github_pat_fine_grained',
      COPILOT_PROVIDER_API_KEY: 'placeholder-token-for-credential-isolation',
    })).toBe('github_pat_fine_grained');
  });
});

describe('resolveApiKey', () => {
  it('returns the API key when it is a real credential', () => {
    expect(resolveApiKey({ COPILOT_PROVIDER_API_KEY: 'sk-byok-key' })).toBe('sk-byok-key');
  });

  it('returns undefined when COPILOT_PROVIDER_API_KEY is the AWF placeholder', () => {
    expect(resolveApiKey({ COPILOT_PROVIDER_API_KEY: COPILOT_PLACEHOLDER_TOKEN })).toBeUndefined();
  });

  it('returns undefined when COPILOT_PROVIDER_API_KEY is the offline-mode dummy sentinel', () => {
    expect(resolveApiKey({ COPILOT_PROVIDER_API_KEY: 'dummy-byok-key-for-offline-mode' })).toBeUndefined();
  });

  it('returns undefined when COPILOT_PROVIDER_API_KEY is the legacy placeholder', () => {
    expect(resolveApiKey({ COPILOT_PROVIDER_API_KEY: 'placeholder-token-for-credential-isolation' })).toBeUndefined();
  });

  it('returns undefined when COPILOT_PROVIDER_API_KEY is not set', () => {
    expect(resolveApiKey({})).toBeUndefined();
  });
});

describe('buildCopilotAuthErrorMessage', () => {
  it('treats an empty stripped BYOK key as missing', () => {
    const message = buildCopilotAuthErrorMessage(401, {
      COPILOT_PROVIDER_BASE_URL: 'https://openrouter.ai/api/v1',
      COPILOT_PROVIDER_API_KEY: 'Bearer   ',
    });

    expect(message).toContain('COPILOT_PROVIDER_API_KEY is not set');
  });
});

describe('isGhesInstance', () => {
  it('returns true for api.enterprise.githubcopilot.com target', () => {
    expect(isGhesInstance('api.enterprise.githubcopilot.com', {})).toBe(true);
  });

  it('returns true when GITHUB_SERVER_URL is a custom GHES hostname', () => {
    expect(isGhesInstance('custom-proxy.internal', { GITHUB_SERVER_URL: 'https://ghes.mycompany.com' })).toBe(true);
  });

  it('returns false when GITHUB_SERVER_URL is github.com', () => {
    expect(isGhesInstance('custom-proxy.internal', { GITHUB_SERVER_URL: 'https://github.com' })).toBe(false);
  });

  it('returns false when GITHUB_SERVER_URL is a *.ghe.com tenant', () => {
    expect(isGhesInstance('custom-proxy.internal', { GITHUB_SERVER_URL: 'https://myorg.ghe.com' })).toBe(false);
  });

  it('returns false when no GHES indicators are present', () => {
    expect(isGhesInstance('api.githubcopilot.com', {})).toBe(false);
  });

  it('returns false when GITHUB_SERVER_URL is unset', () => {
    expect(isGhesInstance('custom-proxy.internal', {})).toBe(false);
  });

  it('returns true when AWF_PLATFORM_TYPE is ghes (highest priority)', () => {
    expect(isGhesInstance('api.githubcopilot.com', { AWF_PLATFORM_TYPE: 'ghes' })).toBe(true);
  });

  it('returns true when AWF_PLATFORM_TYPE is ghes even without GITHUB_SERVER_URL', () => {
    expect(isGhesInstance('custom-proxy.internal', { AWF_PLATFORM_TYPE: 'ghes' })).toBe(true);
  });

  it('returns false when AWF_PLATFORM_TYPE is github.com even if GITHUB_SERVER_URL looks like GHES', () => {
    expect(isGhesInstance('custom-proxy.internal', {
      AWF_PLATFORM_TYPE: 'github.com',
      GITHUB_SERVER_URL: 'https://ghes.mycompany.com',
    })).toBe(false);
  });

  it('returns false when AWF_PLATFORM_TYPE is ghec', () => {
    expect(isGhesInstance('api.enterprise.githubcopilot.com', { AWF_PLATFORM_TYPE: 'ghec' })).toBe(false);
  });

  it('returns false when AWF_PLATFORM_TYPE is ghec-self-hosted', () => {
    expect(isGhesInstance('custom-proxy.internal', {
      AWF_PLATFORM_TYPE: 'ghec-self-hosted',
      GITHUB_SERVER_URL: 'https://ghes.mycompany.com',
    })).toBe(false);
  });
});

describe('classifyGithubServerHost', () => {
  it('classifies github.com as github', () => {
    expect(classifyGithubServerHost({ GITHUB_SERVER_URL: 'https://github.com' })).toEqual({ kind: 'github' });
  });

  it('classifies *.ghe.com hosts as ghec and returns the tenant subdomain', () => {
    expect(classifyGithubServerHost({ GITHUB_SERVER_URL: 'https://myorg.ghe.com' })).toEqual({
      kind: 'ghec',
      subdomain: 'myorg',
    });
  });

  it('classifies non-ghe.com enterprise hosts as ghes', () => {
    expect(classifyGithubServerHost({ GITHUB_SERVER_URL: 'https://ghes.mycompany.com' })).toEqual({ kind: 'ghes' });
  });

  it('classifies invalid or missing values safely', () => {
    expect(classifyGithubServerHost({ GITHUB_SERVER_URL: 'not-a-url' })).toEqual({ kind: 'invalid' });
    expect(classifyGithubServerHost({})).toEqual({ kind: 'missing' });
  });
});

describe('copilotTargetRequiresGitHubTokenPrefix', () => {
  it('returns true for the Enterprise Copilot endpoint', () => {
    expect(copilotTargetRequiresGitHubTokenPrefix('api.enterprise.githubcopilot.com', {})).toBe(true);
  });

  describe('getGitHubTokenAuthPrefix', () => {
    it.each([
      'api.business.githubcopilot.com',
      'api.enterprise.githubcopilot.com',
      'copilot-api.myorg.ghe.com',
    ])('uses ****** fine-grained PATs on %s', (target) => {
      expect(getGitHubTokenAuthPrefix('github_pat_fine_grained', target)).toBe('Bearer');
    });

    it.each([
      ['api.business.githubcopilot.com', {}],
      ['api.enterprise.githubcopilot.com', {}],
      ['custom-proxy.internal', { GITHUB_SERVER_URL: 'https://ghes.example.com' }],
    ])('uses the Bearer scheme for installation tokens on %s', (target, env) => {
      expect(getGitHubTokenAuthPrefix('ghs_test_installation', target, env)).toBe('Bearer');
    });

    it('retains token for a classic PAT on a Business target', () => {
      expect(getGitHubTokenAuthPrefix('ghp_classic', 'api.business.githubcopilot.com')).toBe('token');
    });
  });

  it('returns true for the Business Copilot endpoint', () => {
    expect(copilotTargetRequiresGitHubTokenPrefix('api.business.githubcopilot.com', {})).toBe(true);
  });

  it('returns true for the Business endpoint even on a *.ghe.com (GHEC) server', () => {
    // Regression: Copilot Business customers set COPILOT_API_TARGET to the
    // business host while running against a *.ghe.com server. isGhesInstance
    // returns false for this combination, so the business host must be matched
    // directly to apply the 'token' prefix. See github/gh-aw#38575.
    expect(copilotTargetRequiresGitHubTokenPrefix('api.business.githubcopilot.com', {
      GITHUB_SERVER_URL: 'https://myorg.ghe.com',
    })).toBe(true);
  });

  it('returns true for the Business host even when AWF_PLATFORM_TYPE=ghec is set', () => {
    // Regression: gh-aw automatically sets AWF_PLATFORM_TYPE=ghec on *.ghe.com
    // (GHEC) runners. The catalog endpoint check must take priority over the
    // platform-type guard so that Copilot Business customers who set
    // COPILOT_API_TARGET=api.business.githubcopilot.com still receive the
    // required 'token' prefix and not 'Bearer'. See github/gh-aw-firewall#5871.
    expect(copilotTargetRequiresGitHubTokenPrefix('api.business.githubcopilot.com', {
      AWF_PLATFORM_TYPE: 'ghec',
    })).toBe(true);
  });

  it('returns true for Business host with AWF_PLATFORM_TYPE=ghec and *.ghe.com server (full production scenario)', () => {
    // Full production scenario from issue #5871: Copilot Business on GHEC.
    // COPILOT_API_TARGET=api.business.githubcopilot.com, GITHUB_SERVER_URL=*.ghe.com,
    // AWF_PLATFORM_TYPE=ghec (auto-injected by gh-aw on GHEC runners).
    expect(copilotTargetRequiresGitHubTokenPrefix('api.business.githubcopilot.com', {
      AWF_PLATFORM_TYPE: 'ghec',
      GITHUB_SERVER_URL: 'https://myorg.ghe.com',
    })).toBe(true);
  });

  it('returns false when AWF_PLATFORM_TYPE=github.com for a non-catalog custom target', () => {
    // The platform override should still suppress the GHES heuristic for
    // custom/unknown proxy targets (only catalog endpoints are unaffected).
    expect(copilotTargetRequiresGitHubTokenPrefix('custom-proxy.internal', {
      AWF_PLATFORM_TYPE: 'github.com',
      GITHUB_SERVER_URL: 'https://ghes.mycompany.com',
    })).toBe(false);
  });

  it('returns true for any GHES instance via the GITHUB_SERVER_URL heuristic', () => {
    expect(copilotTargetRequiresGitHubTokenPrefix('custom-proxy.internal', {
      GITHUB_SERVER_URL: 'https://ghes.mycompany.com',
    })).toBe(true);
  });

  it('returns false for the standard api.githubcopilot.com endpoint', () => {
    expect(copilotTargetRequiresGitHubTokenPrefix('api.githubcopilot.com', {})).toBe(false);
  });

  it('returns false for a GHEC data-residency Copilot target', () => {
    expect(copilotTargetRequiresGitHubTokenPrefix('copilot-api.myorg.ghe.com', {
      GITHUB_SERVER_URL: 'https://myorg.ghe.com',
    })).toBe(false);
  });

  it('returns false for a GHEC data-residency Copilot target with AWF_PLATFORM_TYPE=ghec', () => {
    expect(copilotTargetRequiresGitHubTokenPrefix('copilot-api.myorg.ghe.com', {
      AWF_PLATFORM_TYPE: 'ghec',
      GITHUB_SERVER_URL: 'https://myorg.ghe.com',
    })).toBe(false);
  });

  it('returns false for malformed or non-canonical GHEC data-residency target shapes', () => {
    const env = { GITHUB_SERVER_URL: 'https://myorg.ghe.com' };
    expect(copilotTargetRequiresGitHubTokenPrefix('copilot-api..ghe.com', env)).toBe(false);
    expect(copilotTargetRequiresGitHubTokenPrefix('copilot-api.a.b.ghe.com', env)).toBe(false);
    expect(copilotTargetRequiresGitHubTokenPrefix('copilot-api.myorg.ghe.com.evil.com', env)).toBe(false);
  });

  it('returns false when no token-prefix indicators are present', () => {
    expect(copilotTargetRequiresGitHubTokenPrefix('custom-proxy.internal', {})).toBe(false);
  });
});
