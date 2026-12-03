'use strict';

const { createCopilotAdapter } = require('./copilot');
const { createProxyHandler, createWebSocketUpgradeHandler } = require('../server-factory');

const policy = JSON.stringify({ enabled: true, mode: 'allow', domains: ['docs.example.com'] });
const byok = { COPILOT_PROVIDER_API_KEY: 'test-key', COPILOT_API_TARGET: 'router.example.com' };
const encode = value => Buffer.from(JSON.stringify(value));

describe('Copilot BYOK hosted-web protection', () => {
  it.each([
    ['/responses', { tools: [{ type: 'web_search' }] }],
    ['/v1/chat/completions', { model: 'gpt-4o-search-preview' }],
    ['/api/v1/alpha/search', {}],
    ['/api/v1/batches', { input_file_id: 'file-1' }],
  ])('rejects hosted retrieval and opaque requests at %s', (url, body) => {
    const adapter = createCopilotAdapter({ ...byok, COPILOT_API_BASE_PATH: '/api/v1' });
    expect(() => adapter.getBodyTransform()(encode(body), { url }))
      .toThrow(expect.objectContaining({ statusCode: 403 }));
  });

  it('uses the effective upstream path rather than the incoming path for fallback requests', () => {
    const adapter = createCopilotAdapter({ ...byok, COPILOT_API_BASE_PATH: '/api/v1' });
    expect(() => adapter.getBodyTransform()(encode({}), {
      method: 'POST', url: '/chat/completions', awfUpstreamPath: '/api/v1/alpha/search',
    })).toThrow(expect.objectContaining({ code: 'codex_hosted_web_disabled' }));
  });

  it('checks a standalone search route supplied by a configured base path', () => {
    const adapter = createCopilotAdapter({ ...byok, COPILOT_API_BASE_PATH: '/api/v1/alpha' });
    expect(() => adapter.getBodyTransform()(encode({}), { method: 'POST', url: '/search' }))
      .toThrow(expect.objectContaining({ code: 'codex_hosted_web_disabled' }));
  });

  it('refuses to assume an arbitrary provider enforces OpenAI filters', () => {
    const adapter = createCopilotAdapter({ ...byok, AWF_CODEX_HOSTED_WEB_POLICY: policy });
    expect(() => adapter.getBodyTransform()(encode({ tools: [{ type: 'web_search' }] }), { url: '/responses' }))
      .toThrow(expect.objectContaining({ code: 'codex_hosted_web_policy_unsupported' }));
  });

  it.each([
    { model: 'vendor/model:online' },
    { models: ['vendor/model', 'vendor/model:online'] },
    { plugins: [{ id: 'web' }] },
    { tools: [{ type: 'web_fetch_20250910' }] },
  ])('rejects provider-specific hosted retrieval: %j', body => {
    const adapter = createCopilotAdapter({ ...byok, AWF_CODEX_HOSTED_WEB_POLICY: policy });
    expect(() => adapter.getBodyTransform()(encode(body), { url: '/chat/completions' }))
      .toThrow(expect.objectContaining({ code: 'codex_hosted_web_policy_unsupported' }));
  });

  it('enforces enabled filters on the actual OpenAI API after other transforms', () => {
    const adapter = createCopilotAdapter({
      ...byok, COPILOT_API_TARGET: 'https://api.openai.com', AWF_CODEX_HOSTED_WEB_POLICY: policy,
    }, { bodyTransform: () => encode({ tools: [{ type: 'web_search' }] }) });
    const result = adapter.getBodyTransform()(encode({ model: 'example' }), { url: '/v1/responses' });
    expect(JSON.parse(result).tools[0].filters).toEqual({ allowed_domains: ['docs.example.com'] });
  });

  it('exposes a dedicated policy-only transform for retry attempts', () => {
    const adapter = createCopilotAdapter(byok, { bodyTransform: () => { throw new Error('must not rerun'); } });
    expect(() => adapter._enforceHostedWeb(encode({ model: 'gpt-4o-search-preview' }), {
      method: 'POST', url: '/chat/completions',
    })).toThrow(expect.objectContaining({ code: 'codex_hosted_web_disabled' }));
    const req = { method: 'POST', url: '/chat/completions' };
    adapter._enforceHostedWeb(encode({ model: 'ordinary-model' }), req);
    expect(req.awfHostedWebAttemptTransform).toBe(adapter._enforceHostedWeb);
  });

  it('protects custom targets using cloud OIDC even without a static key', () => {
    const adapter = createCopilotAdapter({ COPILOT_API_TARGET: 'router.example.com' });
    expect(adapter._hostedWebPolicy).toEqual({ enabled: false, mode: null, domains: [] });
    expect(() => adapter.getBodyTransform()(encode({ tools: [{ type: 'web_search' }] }), { url: '/responses' }))
      .toThrow(expect.objectContaining({ code: 'codex_hosted_web_disabled' }));
  });

  it.each([
    { COPILOT_GITHUB_TOKEN: 'test-token' },
    { COPILOT_PROVIDER_API_KEY: 'test-key' },
  ])('does not impose OpenAI protocol rules on the GitHub Copilot catalog: %j', env => {
    const adapter = createCopilotAdapter(env);
    expect(adapter._hostedWebPolicy).toBeUndefined();
    expect(adapter._enforceHostedWeb).toBeUndefined();
    expect(adapter.getBodyTransform()(encode({ tools: [{ type: 'web_search' }] }), { url: '/responses' })).toBeNull();
  });

  it('rejects compressed bodies and upgrades before authentication or dispatch', () => {
    const adapter = createCopilotAdapter(byok);
    const auth = jest.spyOn(adapter, 'getAuthHeaders');
    const dispatch = jest.fn();
    const res = { writeHead: jest.fn(), end: jest.fn() };
    createProxyHandler(adapter, () => false, dispatch)(
      { method: 'POST', url: '/responses', headers: { 'content-encoding': 'gzip' } }, res,
    );
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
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
