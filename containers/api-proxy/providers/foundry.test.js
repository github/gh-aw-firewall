'use strict';

const { createFoundryAdapter } = require('./foundry');
const { buildUpstreamPath } = require('../proxy-utils');
const { buildRequestHeaders } = require('../request-headers');
const { createProxyHandler, createWebSocketUpgradeHandler } = require('../server-factory');

describe('Foundry adapter', () => {
  const target = 'resource.services.ai.azure.com';

  it.each([
    {},
    { FOUNDRY_API_TARGET: target },
    { FOUNDRY_API_KEY: 'test-key' },
    { FOUNDRY_ENTRA_TOKEN: 'test-token' },
    { FOUNDRY_API_TARGET: target, FOUNDRY_ENTRA_TOKEN: 'test-token' },
    { FOUNDRY_API_TARGET: ' ', FOUNDRY_API_KEY: 'test-key' },
    { FOUNDRY_API_TARGET: target, FOUNDRY_API_KEY: ' ', FOUNDRY_ENTRA_TOKEN: ' ' },
  ])('does not bind without both an endpoint and credentials: %j', env => {
    const adapter = createFoundryAdapter(env);
    expect(adapter.isEnabled()).toBe(false);
    expect(adapter.alwaysBind).toBe(false);
    expect(adapter.participatesInValidation).toBe(false);
    expect(adapter.getValidationProbe()).toBeNull();
    expect(adapter.getReflectionInfo().configured).toBe(false);
    expect(adapter.getReflectionInfo().auth_type).toBeNull();
    expect(adapter.getAuthHeaders()).toEqual({});
  });

  it('injects the key and preserves native decision paths without startup inference', () => {
    const adapter = createFoundryAdapter({ FOUNDRY_API_TARGET: `https://${target}`, FOUNDRY_API_KEY: ' test-key ' });
    expect(adapter.isEnabled()).toBe(true);
    expect(adapter.port).toBe(10005);
    expect(adapter.isManagementPort).toBe(false);
    expect(adapter.getTargetHost()).toBe(target);
    expect(adapter.getTargetScheme()).toBe('https');
    expect(adapter.getAuthHeaders()).toEqual({ 'api-key': 'test-key' });
    expect(adapter.getBasePath()).toBe('');
    expect(adapter.getBodyTransform()(Buffer.from('{}'), { url: '/providers/microsoft/v1/systemone' })).toBeNull();
    expect(buildUpstreamPath('/providers/microsoft/v1/systemone', target, adapter.getBasePath()))
      .toBe('/providers/microsoft/v1/systemone');
    expect(adapter.getValidationProbe()).toEqual(expect.objectContaining({ skip: true }));
    expect(adapter.getModelsFetchConfig()).toBeNull();
    expect(adapter.getReflectionInfo()).toEqual(expect.objectContaining({
      provider: 'foundry', port: 10005, configured: true, models_url: null, models_cache_key: null,
    }));
    expect(JSON.stringify(adapter.getReflectionInfo())).not.toContain('test-key');
  });

  it('ignores Entra tokens even when an API key is configured', () => {
    const adapter = createFoundryAdapter({
      FOUNDRY_API_TARGET: target,
      FOUNDRY_ENTRA_TOKEN: ' test-token ',
      FOUNDRY_API_KEY: 'test-key',
    });
    expect(adapter.getAuthHeaders()).toEqual({ 'api-key': 'test-key' });
    expect(adapter.getReflectionInfo().auth_type).toBe('static-key');
  });

  it('supports explicit OpenAI-compatible base paths with an API key', () => {
    const adapter = createFoundryAdapter({
      FOUNDRY_API_TARGET: target,
      FOUNDRY_API_KEY: 'test-key',
      FOUNDRY_API_BASE_PATH: '/openai/v1/',
    });
    expect(adapter.isEnabled()).toBe(true);
    expect(buildUpstreamPath('/chat/completions?api-version=preview', target, adapter.getBasePath()))
      .toBe('/openai/v1/chat/completions?api-version=preview');
    expect(buildUpstreamPath('/openai/v1/chat/completions', target, adapter.getBasePath()))
      .toBe('/openai/v1/chat/completions');
  });

  it('replaces client-supplied auth rather than forwarding placeholders', () => {
    const adapter = createFoundryAdapter({ FOUNDRY_API_TARGET: target, FOUNDRY_API_KEY: 'test-key' });
    const headers = buildRequestHeaders(Buffer.from('{}'), 2, {
      headers: { authorization: '******', 'api-key': 'placeholder', 'x-api-key': 'placeholder' },
    }, { injectHeaders: adapter.getAuthHeaders(), provider: adapter.name, targetHost: target, requestId: 'foundry-test' });
    expect(headers.authorization).toBeUndefined();
    expect(headers['x-api-key']).toBeUndefined();
    expect(headers.Authorization).toBeUndefined();
    expect(headers['api-key']).toBe('test-key');
  });

  it.each([
    ['', '/providers/microsoft/v1/systemone'],
    ['/providers/microsoft/v1', '/systemone'],
    ['/providers/microsoft/v1', '/providers/microsoft/v1/systemone'],
    ['', '/chat/completions'],
    ['', '/v1/responses'],
    ['', '/openai/v1/embeddings'],
    ['', '/openai/deployments/decision-1/completions?api-version=preview'],
    ['/openai/v1', '/chat/completions?api-version=preview'],
    ['/openai/v1', '/openai/v1/chat/completions'],
    ['/custom/v1', '/responses'],
  ])('allows inference with base %s and path %s', (basePath, url) => {
    const adapter = createFoundryAdapter({
      FOUNDRY_API_TARGET: target, FOUNDRY_API_KEY: 'test-key', FOUNDRY_API_BASE_PATH: basePath,
    });
    expect(adapter.isRequestAllowed({ method: 'POST', url, headers: {} })).toBe(true);
  });

  it.each([
    '/openai/v1/files', '/openai/v1/files/file123/content',
    '/openai/deployments/model/files', '/deployments/model',
    '/providers/microsoft/v1/systemone/extra', '/chat/completions/extra',
    '/admin/chat/completions', '/responses/delete', '/systemone',
    '/openai/v1/../files', '/openai/v1/%2e%2e/files',
    '/openai/v1/%2e%2e/chat/completions', '/openai//v1/chat/completions',
    '/openai\\v1\\chat/completions', '/chat%2fcompletions',
    '/responses#fragment', '//other.example/responses', 'https://other.example/responses',
  ])('rejects non-inference and ambiguous paths: %s', url => {
    const adapter = createFoundryAdapter({ FOUNDRY_API_TARGET: target, FOUNDRY_API_KEY: 'test-key' });
    expect(adapter.isRequestAllowed({ method: 'POST', url, headers: {} })).toBe(false);
  });

  it.each(['GET', 'DELETE', 'PUT', 'PATCH', 'HEAD', 'OPTIONS'])('rejects %s inference requests', method => {
    const adapter = createFoundryAdapter({ FOUNDRY_API_TARGET: target, FOUNDRY_API_KEY: 'test-key' });
    expect(adapter.isRequestAllowed({ method, url: '/responses', headers: {} })).toBe(false);
  });

  it.each([
    ['/openai/v1/chat/completions', { model: 'gpt-4o-search-preview', messages: [] }],
    ['/openai/v1/chat/completions', { model: 'model', web_search_options: {} }],
    ['/openai/v1/responses', { model: 'model', tools: [{ type: 'web_search' }] }],
  ])('rejects OpenAI hosted retrieval by default at %s: %j', (url, body) => {
    const adapter = createFoundryAdapter({ FOUNDRY_API_TARGET: target, FOUNDRY_API_KEY: 'test-key' });
    expect(() => adapter.getBodyTransform()(Buffer.from(JSON.stringify(body)), { url }))
      .toThrow(expect.objectContaining({ code: 'codex_hosted_web_disabled' }));
  });

  it('fails closed for enabled policy because Foundry deployments may not enforce OpenAI filters', () => {
    const adapter = createFoundryAdapter({
      FOUNDRY_API_TARGET: target, FOUNDRY_API_KEY: 'test-key',
      AWF_CODEX_HOSTED_WEB_POLICY: JSON.stringify({ enabled: true, mode: 'allow', domains: ['docs.example.com'] }),
    });
    expect(() => adapter.getBodyTransform()(Buffer.from('{"tools":[{"type":"web_search"}]}'), { url: '/responses' }))
      .toThrow(expect.objectContaining({ code: 'codex_hosted_web_policy_unsupported' }));
  });

  it('does not apply OpenAI body semantics to native SystemOne decisions', () => {
    const adapter = createFoundryAdapter({
      FOUNDRY_API_TARGET: target, FOUNDRY_API_KEY: 'test-key',
      FOUNDRY_API_BASE_PATH: '/providers/microsoft/v1',
    });
    const body = Buffer.from('{"model":"search-preview","web_search_options":{}}');
    expect(adapter.getBodyTransform()(body, { url: '/systemone' })).toBeNull();
    const req = {
      method: 'POST', url: '/responses', awfUpstreamPath: '/providers/microsoft/v1/systemone',
    };
    expect(adapter._enforceHostedWeb(body, req)).toBeNull();
    expect(req.awfHostedWebAttemptTransform).toBe(adapter._enforceHostedWeb);
  });

  it('rejects compressed requests and upgrades before authentication or dispatch', () => {
    const adapter = createFoundryAdapter({ FOUNDRY_API_TARGET: target, FOUNDRY_API_KEY: 'test-key' });
    const auth = jest.spyOn(adapter, 'getAuthHeaders');
    const dispatch = jest.fn();
    const res = { writeHead: jest.fn(), end: jest.fn() };
    createProxyHandler(adapter, () => false, dispatch)(
      { method: 'POST', url: '/responses', headers: { 'content-encoding': 'gzip' } }, res,
    );
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('hosted_web_transport_unsupported');
    const socket = { write: jest.fn(), destroy: jest.fn() };
    createWebSocketUpgradeHandler(adapter, dispatch)(
      { method: 'GET', url: '/responses', headers: { upgrade: 'websocket' } }, socket, Buffer.alloc(0),
    );
    expect(socket.write).toHaveBeenCalledWith(expect.stringContaining('403 Forbidden'));
    expect(auth).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
