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

async function dispatch(adapter, body) {
  const upstream = makeProxyReq();
  jest.spyOn(https, 'request').mockImplementation(() => upstream);
  const req = makeReq('/v1beta/models/gemini:generateContent');
  const res = makeRes();
  proxyRequest(req, res, adapter.getTargetHost(), adapter.getAuthHeaders(), adapter.name, '', adapter.getBodyTransform());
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
