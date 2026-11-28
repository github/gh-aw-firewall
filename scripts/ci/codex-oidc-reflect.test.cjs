'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

if (process.env.AWF_CODEX_TEST_PRELOAD === '1') {
  // Bind only network and filesystem locations; keep the real reflection parser and auth gate.
  const actions = process.env.AWF_TEST_GH_AW_ACTIONS_DIR;
  require(path.join(actions, 'constants.cjs')).TMP_GH_AW_PATH = process.env.HOME;
  require(path.join(actions, 'awf_reflect_paths.cjs')).AWF_REFLECT_OUTPUT_PATH =
    path.join(process.env.HOME, 'awf-reflect.json');
  const realFetch = global.fetch;
  global.fetch = (url, options) => {
    assert.equal(url, 'http://api-proxy:10000/reflect', 'Unexpected harness network request');
    return realFetch(process.env.AWF_CODEX_TEST_REFLECT_URL, options);
  };
} else {
  const { test, after } = require('node:test');
  const os = require('node:os');
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const proxy = path.resolve(__dirname, '../../containers/api-proxy');
  const logDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-codex-oidc-logs-'));
  const originalLogDirectory = process.env.AWF_TOKEN_LOG_DIR;
  process.env.AWF_TOKEN_LOG_DIR = logDirectory;
  const { createOpenAIAdapter } = require(path.join(proxy, 'providers/openai'));
  const { createManagementHandlers } = require(path.join(proxy, 'management'));
  const { createProviderServer } = require(path.join(proxy, 'server-factory'));
  if (originalLogDirectory === undefined) delete process.env.AWF_TOKEN_LOG_DIR;
  else process.env.AWF_TOKEN_LOG_DIR = originalLogDirectory;
  after(async () => {
    await require(path.join(proxy, 'token-persistence')).closeLogStream();
    fs.rmSync(logDirectory, { recursive: true, force: true });
  });
  const actions = process.env.AWF_TEST_GH_AW_ACTIONS_DIR;
  const codex = process.env.AWF_TEST_CODEX_BINARY;
  assert.ok(actions && codex, 'Set AWF_TEST_GH_AW_ACTIONS_DIR and AWF_TEST_CODEX_BINARY to the pinned test dependencies');

  for (const [provider, authMode, requestedProvider] of [
    ['openai', 'github-oidc', 'openai'],
    ['azure', 'github-oidc', 'azure'],
    ['openai', 'static-key', 'openai'],
    ['openai', 'unconfigured', 'openai'],
    ['openai', 'github-oidc', 'azure'],
  ]) {
    test(`Codex ${requestedProvider} startup with ${provider}/${authMode}`,
      { timeout: 15000 }, async t => {
        const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'awf-codex-oidc-')));
        t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
        const adapter = createOpenAIAdapter(authMode === 'github-oidc' ? {
          AWF_AUTH_TYPE: 'github-oidc',
          AWF_AUTH_PROVIDER: provider,
          ACTIONS_ID_TOKEN_REQUEST_URL: 'https://actions.example/oidc',
          ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'test-request-token',
          AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID: 'idp_test',
          AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID: 'sa_test',
          ...(provider === 'azure' ? {
            AWF_AUTH_AZURE_TENANT_ID: 'test-tenant',
            AWF_AUTH_AZURE_CLIENT_ID: 'test-client',
            OPENAI_API_TARGET: 'test-resource.openai.azure.com',
          } : {}),
        } : { OPENAI_API_KEY: authMode === 'static-key' ? 'test-api-key' : undefined });
        const tokenProvider = adapter.getOidcProvider();
        t.after(() => tokenProvider?.shutdown());
        if (tokenProvider) {
          tokenProvider._cachedToken = 'test-access-token';
          tokenProvider._expiresAt = Date.now() / 1000 + 300;
        }
        const handlers = createManagementHandlers({
          getAdapters: () => [adapter],
          getCachedModels: () => ({ openai: ['gpt-5.4'] }),
          isModelFetchComplete: () => true,
          getModelAliases: () => null,
          getModelFallback: () => null,
          getEffectiveModelFallback: () => ({}),
          getAiCreditsUsage: () => ({}),
          getMaxRunsUsage: () => ({}),
          getMaxCacheMissesUsage: () => ({}),
          getPermissionDeniedUsage: () => ({}),
        });
        const server = createProviderServer(adapter, {
          ...handlers,
          checkRateLimit: () => false,
          proxyRequest: () => assert.fail('Version-only Codex must not perform inference'),
        });
        const requests = [];
        server.prependListener('request', req => requests.push([req.method, req.url]));
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        t.after(async () => {
          server.closeAllConnections();
          await new Promise(resolve => server.close(resolve));
        });
        const codexHome = path.join(directory, '.codex');
        fs.mkdirSync(codexHome);
        const config = path.join(codexHome, 'config.toml');
        fs.writeFileSync(config, 'model_provider = "openai-proxy"\n' +
          '[model_providers.openai-proxy]\nname = "AWF"\n' +
          'base_url = "http://unused:1/v1"\nwire_api = "responses"\nrequires_openai_auth = false\n');
        const child = spawn(process.execPath, [
          '--require', __filename, path.join(actions, 'codex_harness.cjs'), codex, '--version',
        ], {
          cwd: directory,
          env: {
            PATH: process.env.PATH,
            HOME: directory,
            TMPDIR: directory,
            CODEX_HOME: codexHome,
            AWF_TEST_GH_AW_ACTIONS_DIR: actions,
            AWF_CODEX_TEST_PRELOAD: '1',
            AWF_CODEX_TEST_REFLECT_URL: `http://127.0.0.1:${server.address().port}/reflect`,
            AWF_REFLECT_ENABLED: '1',
            GH_AW_LLM_PROVIDER: 'openai',
            GH_AW_CODEX_OIDC_AUTH: requestedProvider,
            GH_AW_HARNESS_MAX_RETRIES: '0',
            GH_AW_TMP_DIR: directory,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', chunk => { stdout += chunk; });
        child.stderr.on('data', chunk => { stderr += chunk; });
        const [code] = await once(child, 'exit');
        const shouldStart = authMode === 'github-oidc' && provider === requestedProvider;
        assert.equal(code, shouldStart ? 0 : 1, stderr);
        const reflection = fs.readFileSync(path.join(directory, 'awf-reflect.json'), 'utf8');
        const endpoint = JSON.parse(reflection).endpoints[0];
        assert.equal(endpoint.auth_type, authMode === 'github-oidc' ? `github-oidc/${provider}` : 'static-key');
        assert.equal(endpoint.configured, authMode !== 'unconfigured');
        for (const credential of ['test-request-token', 'test-access-token', 'test-api-key']) {
          assert.ok(!reflection.includes(credential));
        }
        assert.deepEqual(requests, Array(shouldStart ? 2 : 1).fill(['GET', '/reflect']));
        if (shouldStart) {
          assert.match(stdout, /codex-cli 0\.159\.3/);
          assert.ok(fs.readFileSync(config, 'utf8').includes(`base_url = "${endpoint.base_url}"`));
        } else {
          assert.equal(stdout, '');
          assert.match(stderr, /refusing to start Codex/);
        }
      });
  }
}
