'use strict';

const https = require('https');
const zlib = require('zlib');
const {
  makeReq, makeRes, flushPromises, createMockUpstreamCycle,
} = require('./test-helpers/server-mock-factories');

describe('HTTP inference model policy validation', () => {
  const originalEnv = { ...process.env };
  let proxyRequest;

  function load(policy = { AWF_DISALLOWED_MODELS: '["blocked-model"]' }) {
    delete process.env.AWF_ALLOWED_MODELS;
    delete process.env.AWF_DISALLOWED_MODELS;
    Object.assign(process.env, policy);
    jest.isolateModules(() => {
      ({ proxyRequest } = require('./proxy-request'));
    });
  }

  beforeEach(() => {
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('AWF_')) delete process.env[key];
    }
    delete process.env.HTTPS_PROXY;
    load();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...originalEnv };
  });

  async function send(body, { path = '/v1/chat/completions', provider = 'openai',
    method = 'POST', headers = {}, basePath = '', bodyTransform = null } = {}) {
    const upstream = createMockUpstreamCycle(https);
    const req = makeReq(path, headers);
    req.method = method;
    const res = makeRes();
    proxyRequest(req, res, 'api.example.com', {}, provider, basePath, bodyTransform);
    req.emit('data', Buffer.from(body));
    req.emit('end');
    await flushPromises();
    return { upstream, res };
  }

  function expectBlocked({ upstream, res }, reason) {
    expect(upstream.spy).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
    expect(JSON.parse(res.end.mock.calls[0][0]).error).toMatchObject({
      type: 'model_policy_violation', reason,
    });
  }

  it('still rejects a valid request for a disallowed model', async () => {
    expectBlocked(await send('{"model":"blocked-model","messages":[]}'), 'disallowed');
  });

  it.each([
    '{"model":"blocked-model","messages":[]}X',
    '\uFEFF{"model":"blocked-model","messages":[]}',
    '',
    '{}',
    'null',
    '[]',
    '{"model":null}',
    '{"model":42}',
    '{"model":["blocked-model"]}',
    '{"model":{}}',
    '{"model":""}',
    '{"model":"   "}',
  ])('rejects an unverifiable inference model in %j', async body => {
    expectBlocked(await send(body), 'model_unverifiable');
  });

  it('fails closed under an allowlist as well as a denylist', async () => {
    load({ AWF_ALLOWED_MODELS: '["allowed-model"]' });
    expectBlocked(await send('{"model":"blocked-model"}X'), 'model_unverifiable');
  });

  it.each([
    '{"model":"gpt-5-codex"}X',
    '',
    '{}',
    '{"model":null}',
    '{"model":42}',
    '{"model":""}',
    '{"model":"   "}',
  ])('fails closed under the default retired-model policy for %j', async body => {
    load({});
    expectBlocked(await send(body, { provider: 'copilot' }), 'model_unverifiable');
  });

  it('checks the final transformed body under the default retired-model policy', async () => {
    load({});
    expectBlocked(await send('{"model":"gpt-5.3-codex","messages":[]}', {
      provider: 'copilot',
      bodyTransform: () => Buffer.from('{"model":"gpt-5-codex"}X'),
    }), 'model_unverifiable');
  });

  it.each(['auto', 'copilot/auto', 'github-copilot/auto', 'GITHUB/AUTO', 'auto?effort=high'])(
    'rejects unresolved Copilot selector %s before dispatch',
    async model => {
      load({});
      expectBlocked(await send(JSON.stringify({ model, messages: [] }), {
        provider: 'copilot',
      }), 'dynamic_model_unverifiable');
    },
  );

  it('allows a dynamic selector resolved to a supported model before the guard', async () => {
    load({});
    const resolved = Buffer.from('{"model":"gpt-5.3-codex","messages":[]}');
    const { upstream, res } = await send('{"model":"auto","messages":[]}', {
      provider: 'copilot',
      bodyTransform: () => resolved,
    });
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
    expect(upstream.upstreamRequest.write).toHaveBeenCalledWith(resolved);
  });

  it('does not defer an unresolved default Copilot selector to fallback', async () => {
    load({});
    expectBlocked(await send('{"model":"auto"}', {
      provider: 'copilot',
      bodyTransform: (_body, req) => {
        req.awfLocalFallbackState = { provider: 'copilot', model: 'auto' };
        return null;
      },
    }), 'dynamic_model_unverifiable');
  });

  it('does not defer an unverifiable default retired-model rejection to fallback', async () => {
    load({});
    expectBlocked(await send('{}', {
      provider: 'copilot',
      bodyTransform: (_body, req) => {
        req.awfLocalFallbackState = { provider: 'copilot', model: null };
        return null;
      },
    }), 'model_unverifiable');
  });

  it.each(['gpt-5.3-codex', 'claude-sonnet-4.6'])('allows supported Copilot model %s without model lists', async model => {
    load({});
    const body = JSON.stringify({ model, messages: [] });
    const { upstream, res } = await send(body, { provider: 'copilot' });
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
    expect(upstream.upstreamRequest.write).toHaveBeenCalledWith(Buffer.from(body));
  });

  it('still rejects an identifiable retired Copilot model without model lists', async () => {
    load({});
    const { upstream, res } = await send('{"model":"gpt-5-codex","messages":[]}', {
      provider: 'copilot',
    });
    expect(upstream.spy).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(400, expect.any(Object));
    expect(JSON.parse(res.end.mock.calls[0][0]).error).toMatchObject({
      type: 'retired_model', message: expect.stringContaining("'gpt-5-codex' is retired"),
    });
  });

  it.each([
    ['POST', '/v1/files'],
    ['POST', '/v1/responses/resp_123/cancel'],
    ['GET', '/v1/models'],
  ])('preserves Copilot %s %s outside inference without model lists', async (method, path) => {
    load({});
    const { upstream, res } = await send('{}', { provider: 'copilot', method, path });
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
  });

  it.each([
    ['copilot', '/chat/completions'],
    ['openai', '/v1/responses/?stream=true'],
    ['openai', '/v1/decisions'],
    ['openai', '/v1/completions'],
    ['openai', '/v1/embeddings'],
    ['anthropic', '/v1/messages'],
    ['anthropic', '/messages'],
    ['openai', '/v1\\responses'],
    ['openai', '/v1/unused/../responses'],
    ['openai', '/v1/%63hat/completions'],
    ['openai', '/v1/chat%2Fcompletions'],
    ['openai', '/serving-endpoints/example/invocations'],
    ['openai', '/v1/images/generations'],
    ['openai', '/v1/audio/speech'],
    ['copilot', '/v1/systemone'],
  ])('rejects an unverifiable model for %s %s', async (provider, path) => {
    expectBlocked(await send('{"model":"blocked-model"}X', { provider, path }), 'model_unverifiable');
  });

  it.each(['POST', 'PUT', 'PATCH'])('does not trust content-type on %s inference', async method => {
    expectBlocked(await send('{"model":"blocked-model"}X', {
      method, headers: { 'content-type': 'text/plain' },
    }), 'model_unverifiable');
  });

  it('checks the final transformed body before dispatch', async () => {
    expectBlocked(await send('{"model":"allowed-model","messages":[]}', {
      bodyTransform: () => Buffer.from('{"model":"blocked-model"}X'),
    }), 'model_unverifiable');
  });

  it('does not defer an unverifiable model rejection to fallback', async () => {
    expectBlocked(await send('{"model":"blocked-model"}X', {
      bodyTransform: (_body, req) => {
        req.awfLocalFallbackState = { provider: 'openai', model: null };
        return null;
      },
    }), 'model_unverifiable');
  });

  it('rejects compressed inference bytes that cannot be checked', async () => {
    expectBlocked(await send(zlib.gzipSync('{"model":"blocked-model","messages":[]}'), {
      headers: { 'content-encoding': 'gzip' },
    }), 'model_unverifiable');
  });

  it('recognizes inference with an upstream base-path prefix', async () => {
    expectBlocked(await send('{"model":"blocked-model"}X', {
      path: '/responses', basePath: '/custom/v1',
    }), 'model_unverifiable');
  });

  it.each([
    ['/messages', '{}'],
    ['/messages', '{"model":null}'],
    ['/messages', '{"model":"gpt-5-codex"}X'],
    ['/%6dessages/?stream=true', '{}'],
    ['/unused/../messages', '{}'],
  ])(
    'checks the incoming Copilot endpoint %s with a base-path prefix for %s',
    async (path, body) => {
      load({});
      expectBlocked(await send(body, {
        provider: 'copilot', path, basePath: '/api',
      }), 'model_unverifiable');
    },
  );

  it('preserves prefixed Copilot thread messages outside inference', async () => {
    load({});
    const { upstream, res } = await send('{"role":"user","content":"hello"}', {
      provider: 'copilot', path: '/v1/threads/thread_123/messages', basePath: '/api',
    });
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
  });

  it('allows a valid permitted model', async () => {
    const { upstream, res } = await send('{"model":"allowed-model","messages":[]}');
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
  });

  it.each([
    ['POST', '/v1/files', 'multipart/form-data; boundary=test', '--test\r\nfile bytes'],
    ['POST', '/v1/uploads', 'application/octet-stream', 'file bytes'],
    ['POST', '/v1/responses/resp_123/cancel', 'application/json', '{}'],
    ['POST', '/v1/threads/thread_123/messages', 'application/json', '{"role":"user","content":"hello"}'],
    ['POST', '/v1/batches', 'application/json', '{"input_file_id":"file_123"}'],
    ['GET', '/v1/models', 'application/json', ''],
  ])('preserves %s %s without a model', async (method, path, contentType, body) => {
    const { upstream, res } = await send(body, {
      method, path, headers: { 'content-type': contentType },
    });
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
    expect(Buffer.concat(upstream.upstreamRequest.write.mock.calls.map(([chunk]) => chunk)))
      .toEqual(Buffer.from(body));
  });

  it('preserves malformed-body passthrough when no model policy is configured', async () => {
    load({});
    const body = '{"model":"blocked-model"}X';
    const { upstream, res } = await send(body);
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
    expect(upstream.upstreamRequest.write).toHaveBeenCalledWith(Buffer.from(body));
  });

  it.each(['gemini', 'vertex'])('checks the URL model for %s even with a conflicting body model', async provider => {
    expectBlocked(await send('{"model":"allowed-model","contents":[]}', {
      provider, path: '/v1beta/models/blocked-model:generateContent',
    }), 'disallowed');
  });

  it.each(['gemini', 'vertex'])('allows %s inference with a model only in the URL', async provider => {
    load({ AWF_ALLOWED_MODELS: '["allowed-model"]' });
    const { upstream, res } = await send('{"contents":[]}', {
      provider, path: '/v1beta/models/allowed-model:streamGenerateContent?alt=sse',
    });
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
  });

  it.each([
    ['openai', '/model/blocked-model/invoke'],
    ['copilot', '/model/blocked-model/invoke-with-response-stream'],
    ['openai', '/model/blocked-model/converse'],
    ['copilot', '/model/blocked-model/converse-stream'],
    ['anthropic', '/v1/projects/p/locations/us/publishers/anthropic/models/blocked-model:rawPredict'],
    ['anthropic', '/v1/projects/p/locations/us/publishers/anthropic/models/blocked-model:streamRawPredict'],
    ['gemini', '/v1beta/%6dodels%2Fblocked-model%3AgenerateContent'],
    ['gemini', '/v1beta/models/blocked-model:countTokens'],
    ['openai', '/model%2Fblocked-model%2Finvoke'],
  ])('checks the authoritative URL model for %s %s', async (provider, path) => {
    expectBlocked(await send('{"model":"allowed-model"}', { provider, path }), 'disallowed');
  });

  it.each([
    ['gemini', '/v1beta/models/:generateContent'],
    ['openai', '/model/invoke'],
    ['openai', '/model//converse'],
  ])('rejects an absent native URL model for %s %s', async (provider, path) => {
    expectBlocked(await send('{"model":"allowed-model"}', { provider, path }), 'model_unverifiable');
  });

  it.each(['{}', '{"model":"allowed-model"}'])('rejects an unclassifiable path with body %s', async body => {
    expectBlocked(await send(body, { path: '/v1/%ZZ/chat/completions' }), 'model_unverifiable');
  });

  it('uses the body model for the Vertex count-tokens service action', async () => {
    load({ AWF_ALLOWED_MODELS: '["allowed-model"]' });
    const { upstream, res } = await send('{"model":"allowed-model"}', {
      provider: 'anthropic',
      path: '/v1/projects/p/locations/us/publishers/anthropic/models/count-tokens:rawPredict',
    });
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
  });

  it('still checks the body model for the Vertex count-tokens service action', async () => {
    expectBlocked(await send('{"model":"blocked-model"}', {
      provider: 'anthropic',
      path: '/v1/projects/p/locations/us/publishers/anthropic/models/count-tokens:rawPredict',
    }), 'disallowed');
  });

  it('preserves unclassifiable paths when no model policy is configured', async () => {
    load({});
    const { upstream, res } = await send('{}', { path: '/v1/%ZZ/chat/completions' });
    expect(upstream.spy).toHaveBeenCalledTimes(1);
    expect(res.end).not.toHaveBeenCalled();
  });
});
