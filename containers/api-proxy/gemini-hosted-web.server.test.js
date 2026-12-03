'use strict';

const https = require('https');
const {
  makeReq, makeRes, makeProxyReq, setupServerTestEnv, flushPromises,
} = require('./test-helpers/server-mock-factories');
const { createGoogleProviderAdapter } = require('./providers/google-adapter');

let proxyRequest;
setupServerTestEnv(() => {
  ({ proxyRequest } = require('./server'));
  return { proxyRequest };
});

async function dispatch(adapter, body, url = '/v1beta/models/gemini:generateContent', method = 'POST', basePath = '') {
  const upstream = makeProxyReq();
  jest.spyOn(https, 'request').mockImplementation(() => upstream);
  const req = makeReq(url);
  req.method = method;
  const res = makeRes();
  proxyRequest(req, res, adapter.getTargetHost(), adapter.getAuthHeaders(), adapter.name, basePath, adapter.getBodyTransform());
  req.emit('data', Buffer.from(JSON.stringify(body)));
  req.emit('end');
  await flushPromises();
  const written = upstream.write.mock.calls[0];
  return { res, upstreamBody: written ? JSON.parse(written[0].toString()) : null };
}

describe.each(['gemini', 'vertex'])('%s route hosted-web enforcement', provider => {
  afterEach(() => jest.restoreAllMocks());
  const credentials = { GEMINI_API_KEY: 'test-key', GOOGLE_API_KEY: 'test-key' };

  it.each(['url_context', 'google_search', 'google_search_retrieval', 'urlContext', 'googleSearch', 'googleSearchRetrieval'])(
    'rejects %s without policy before upstream dispatch', async field => {
      const adapter = createGoogleProviderAdapter(provider, credentials);
      const { res, upstreamBody } = await dispatch(adapter, {
        contents: [{ parts: [{ text: 'private query' }] }], tools: [{ [field]: {} }],
      });

      expect(upstreamBody).toBeNull();
      expect(https.request).not.toHaveBeenCalled();
      expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
      const error = JSON.parse(res.end.mock.calls[0][0]).error;
      expect(error.code).toBe('gemini_hosted_web_disabled');
      expect(error.message).not.toContain('private query');
    },
  );

  it('preserves ordinary requests and an injected asynchronous model transform', async () => {
    const adapter = createGoogleProviderAdapter(provider, credentials, {
      bodyTransform: async body => Buffer.from(JSON.stringify({ ...JSON.parse(body), model: 'resolved' })),
    });
    const body = {
      contents: [{ parts: [{ text: 'hello' }] }],
      tools: [{ functionDeclarations: [{ name: 'local_tool' }] }],
    };
    expect((await dispatch(adapter, body)).upstreamBody).toEqual({ ...body, model: 'resolved' });
  });

  it('runs policy after injected transforms so they cannot introduce retrieval', async () => {
    const adapter = createGoogleProviderAdapter(provider, credentials, {
      bodyTransform: body => Buffer.from(JSON.stringify({ ...JSON.parse(body), tools: [{ googleSearch: {} }] })),
    });
    const { res } = await dispatch(adapter, { contents: [] });
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('gemini_hosted_web_disabled');
  });
});

describe('Vertex protocol-specific hosted-web enforcement', () => {
  afterEach(() => jest.restoreAllMocks());
  const url = method => `/v1/projects/p/locations/us-east5/publishers/anthropic/models/claude-sonnet:${method}?alt=sse`;
  const body = { messages: [], tools: [{ type: 'web_search_20250305', name: 'web_search' }] };
  const claudePolicy = JSON.stringify({ enabled: true, mode: 'allow', domains: ['docs.github.com'], maxUses: 2 });
  const geminiPolicy = JSON.stringify({ enabled: true, mode: 'block', domains: ['example.com'] });

  it.each(['rawPredict', 'streamRawPredict'])('applies Claude policy on %s', async method => {
    const adapter = createGoogleProviderAdapter('vertex', {
      GOOGLE_API_KEY: 'test-key', AWF_CLAUDE_HOSTED_WEB_POLICY: claudePolicy,
      AWF_GEMINI_HOSTED_WEB_POLICY: geminiPolicy,
    });
    const { upstreamBody } = await dispatch(adapter, body, url(method));
    expect(upstreamBody.tools[0]).toMatchObject({ allowed_domains: ['docs.github.com'], max_uses: 2 });
  });

  it('rejects Claude hosted web by default, even with a Gemini policy', async () => {
    const adapter = createGoogleProviderAdapter('vertex', {
      GOOGLE_API_KEY: 'test-key', AWF_GEMINI_HOSTED_WEB_POLICY: geminiPolicy,
    });
    const { res } = await dispatch(adapter, body, url('rawPredict'));
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('claude_hosted_web_disabled');
  });

  it('does not apply Claude policy to Gemini requests', async () => {
    const adapter = createGoogleProviderAdapter('vertex', {
      GOOGLE_API_KEY: 'test-key', AWF_CLAUDE_HOSTED_WEB_POLICY: claudePolicy,
    });
    const { res } = await dispatch(adapter, { tools: [{ googleSearch: {} }] });
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('gemini_hosted_web_disabled');
  });

  it('runs Claude policy after an injected asynchronous transform', async () => {
    const adapter = createGoogleProviderAdapter('vertex', { GOOGLE_API_KEY: 'test-key' }, {
      bodyTransform: async () => Buffer.from(JSON.stringify(body)),
    });
    const { res } = await dispatch(adapter, { messages: [] }, url('streamRawPredict'));
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('claude_hosted_web_disabled');
  });

  it('rejects Vertex batch creation before contacting upstream but permits job reads', async () => {
    const adapter = createGoogleProviderAdapter('vertex', { GOOGLE_API_KEY: 'test-key' });
    const path = '/v1/projects/p/locations/us-central1/batchPredictionJobs';
    const rejected = await dispatch(adapter, { inputConfig: { gcsSource: { uris: ['gs://private'] } } }, path);
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(rejected.res.end.mock.calls[0][0]).error.code).toBe('gemini_hosted_web_policy_unsupported');
    const read = await dispatch(adapter, {}, `${path}/123`, 'GET');
    expect(read.upstreamBody).toEqual({});
  });

  it('uses the configured upstream base path to select Claude policy', async () => {
    const adapter = createGoogleProviderAdapter('vertex', {
      GOOGLE_API_KEY: 'test-key', AWF_CLAUDE_HOSTED_WEB_POLICY: claudePolicy,
    });
    const { upstreamBody } = await dispatch(adapter, body, '/claude:rawPredict', 'POST',
      '/v1/projects/p/locations/us/publishers/anthropic/models');
    expect(upstreamBody.tools[0]).toMatchObject({ allowed_domains: ['docs.github.com'], max_uses: 2 });
  });

  it('blocks Vertex batch creation when the configured base path supplies the parent', async () => {
    const adapter = createGoogleProviderAdapter('vertex', { GOOGLE_API_KEY: 'test-key' });
    const { res } = await dispatch(adapter, {}, '/batchPredictionJobs', 'POST',
      '/v1/projects/p/locations/us');
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('gemini_hosted_web_policy_unsupported');
  });
});
