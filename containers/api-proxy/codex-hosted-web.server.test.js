'use strict';

const https = require('https');
const {
  makeReq,
  makeRes,
  makeProxyReq,
  makeProxyRes,
  setupServerTestEnv,
  flushPromises,
} = require('./test-helpers/server-mock-factories');
const { createOpenAIAdapter } = require('./providers/openai');
const { enforceCodexAttempt } = require('./upstream-dispatch-guards');

let proxyRequest;

setupServerTestEnv(() => {
  ({ proxyRequest } = require('./server'));
  return { proxyRequest };
});

const POLICY = JSON.stringify({
  enabled: true,
  mode: 'allow',
  domains: ['docs.github.com'],
});

async function dispatch(adapter, path, body) {
  const upstreamRequest = makeProxyReq();
  jest.spyOn(https, 'request').mockImplementation(() => upstreamRequest);
  const req = makeReq(path);
  const res = makeRes();
  proxyRequest(
    req,
    res,
    'api.openai.com',
    { Authorization: '******' },
    'openai',
    adapter.getBasePath(),
    adapter.getBodyTransform(),
  );
  req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
  req.emit('end');
  await flushPromises();
  const written = upstreamRequest.write.mock.calls[0];
  return {
    res,
    upstreamBody: written ? JSON.parse(written[0].toString('utf8')) : null,
    upstreamRaw: written ? written[0].toString('utf8') : null,
  };
}

describe('OpenAI Responses access programs', () => {
  afterEach(() => jest.restoreAllMocks());

  const optIn = { AWF_OPENAI_CYBER_ACCESS_PROGRAM: 'daybreak_blue' };
  const body = { model: 'gpt-6-sol', input: 'hello' };

  it.each(['/v1/responses', '/responses?stream=true'])('opts in at %s', async path => {
    const adapter = createOpenAIAdapter(optIn);
    expect((await dispatch(adapter, path, body)).upstreamBody)
      .toEqual({ ...body, access_programs: { cyber: 'daybreak_blue' } });
  });

  it('adds only the missing cyber field alongside hosted-web policy', async () => {
    const adapter = createOpenAIAdapter({ ...optIn, AWF_CODEX_HOSTED_WEB_POLICY: POLICY });
    const request = { ...body, access_programs: { other: true }, tools: [{ type: 'web_search' }] };
    const { upstreamBody } = await dispatch(adapter, '/v1/responses', request);
    expect(upstreamBody.access_programs).toEqual({ other: true, cyber: 'daybreak_blue' });
    expect(upstreamBody.tools[0].filters.allowed_domains).toEqual(['docs.github.com']);
  });

  it.each([
    '{"model":"gpt-6-sol","schema":{"const":9007199254740993}}',
    '{"model":"gpt-6-sol","access_programs":{"other":9007199254740993}}',
    '{"access_programs":{"old":1},"access_programs":{"other":9007199254740993}}',
  ])('preserves numeric lexemes when inserting into %s', async request => {
    const { upstreamRaw } = await dispatch(createOpenAIAdapter(optIn), '/v1/responses', request);
    expect(upstreamRaw).toContain('9007199254740993');
    expect(JSON.parse(upstreamRaw).access_programs.cyber).toBe('daybreak_blue');
  });

  it('supports a custom upstream base path without matching unrelated endpoints', async () => {
    const adapter = createOpenAIAdapter({ ...optIn, OPENAI_API_BASE_PATH: '/gateway' });
    expect((await dispatch(adapter, '/v1/responses', body)).upstreamBody.access_programs)
      .toEqual({ cyber: 'daybreak_blue' });
    jest.restoreAllMocks();
    expect((await dispatch(adapter, '/gateway/v1/responses', body)).upstreamBody.access_programs)
      .toEqual({ cyber: 'daybreak_blue' });
    jest.restoreAllMocks();
    expect((await dispatch(adapter, '/v1/other/responses', body)).upstreamBody).toEqual(body);
  });

  it('applies the OpenAI setting on a cross-provider Responses attempt', () => {
    const adapter = createOpenAIAdapter(optIn);
    const request = { method: 'POST', url: '/v1/responses', awfOriginProvider: 'copilot' };
    const source = Buffer.from(JSON.stringify(body));
    const result = enforceCodexAttempt(source, 'openai', '/gateway/v1/responses', request, () => adapter);
    expect(JSON.parse(result).access_programs).toEqual({ cyber: 'daybreak_blue' });
    expect(JSON.parse(source).access_programs).toBeUndefined();
  });

  it.each([{}, optIn])('preserves client access programs with %j', async env => {
    const request = { ...body, access_programs: { cyber: 'client-choice', other: true } };
    expect((await dispatch(createOpenAIAdapter(env), '/v1/responses', request)).upstreamBody).toEqual(request);
  });

  it.each([
    [{}, '/v1/responses'],
    [{ AWF_OPENAI_CYBER_ACCESS_PROGRAM: 'unknown' }, '/v1/responses'],
    [optIn, '/v1/chat/completions'],
    [optIn, '/v1/responses/compact'],
  ])('leaves requests unchanged with %j at %s', async (env, path) => {
    expect((await dispatch(createOpenAIAdapter(env), path, body)).upstreamBody).toEqual(body);
  });
});

describe('Codex hosted-web policy through the OpenAI adapter', () => {
  afterEach(() => jest.restoreAllMocks());

  it('fails sidecar startup for invalid serialized policy', () => {
    expect(() => createOpenAIAdapter({
      OPENAI_API_KEY: 'sk-test',
      AWF_CODEX_HOSTED_WEB_POLICY: '{"enabled":true}',
    })).toThrow(/AWF_CODEX_HOSTED_WEB_POLICY/);
  });

  it.each([
    ['/v1/responses', { tools: [{ type: 'web_search' }] }],
    ['/responses', { tools: [{ type: 'web_search_preview' }] }],
    ['/v1/responses', { tools: [{ type: 'web_search_future' }] }],
    ['/v1/alpha/search', { input: 'private query' }],
    ['/alpha/search/?source=codex', {}],
    ['/%76%31/alpha/search', {}],
    ['/v1/chat/completions', { model: 'gpt-4o-search-preview', messages: [] }],
    ['/v1/chat/completions', { model: 'gpt-5', web_search_options: {}, messages: [] }],
  ])('rejects hosted retrieval at %s when policy is omitted, including BYOK', async (path, body) => {
    const adapter = createOpenAIAdapter({
      OPENAI_API_KEY: 'sk-test', OPENAI_API_TARGET: 'byok.example',
    });
    const { res, upstreamBody } = await dispatch(adapter, path, body);
    expect(upstreamBody).toBeNull();
    expect(https.request).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('codex_hosted_web_disabled');
  });

  it('rejects opaque file-backed batches instead of skipping their hosted tools', async () => {
    const adapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
    const { res } = await dispatch(adapter, '/v1/batches', {
      input_file_id: 'file-private', endpoint: '/v1/responses', completion_window: '24h',
    });
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('codex_hosted_web_policy_unsupported');
  });

  it('rejects Chat hosted search when an explicit domain policy cannot be enforced', async () => {
    const adapter = createOpenAIAdapter({
      OPENAI_API_KEY: 'sk-test', AWF_CODEX_HOSTED_WEB_POLICY: POLICY,
    });
    const { res } = await dispatch(adapter, '/v1/chat/completions', {
      model: 'gpt-4o-search-preview', web_search_options: {}, messages: [],
    });
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('codex_hosted_web_policy_unsupported');
  });

  it('sends an exactly enforced Responses body upstream after model transforms', async () => {
    const modelTransform = body => {
      const parsed = JSON.parse(body);
      parsed.model = 'resolved-model';
      return Buffer.from(JSON.stringify(parsed));
    };
    const adapter = createOpenAIAdapter(
      { OPENAI_API_KEY: 'sk-test', AWF_CODEX_HOSTED_WEB_POLICY: POLICY },
      { bodyTransform: modelTransform },
    );
    const { upstreamBody } = await dispatch(adapter, '/v1/responses', {
      model: 'alias',
      input: 'search privately',
      tools: [{
        type: 'web_search',
        filters: { allowed_domains: ['github.com'] },
      }],
    });
    expect(upstreamBody).toEqual({
      model: 'resolved-model',
      input: 'search privately',
      tools: [{
        type: 'web_search',
        filters: { allowed_domains: ['docs.github.com'] },
      }],
    });
  });

  it('sends an exactly enforced standalone search body upstream', async () => {
    const adapter = createOpenAIAdapter({
      OPENAI_API_KEY: 'sk-test',
      AWF_CODEX_HOSTED_WEB_POLICY: POLICY,
    });
    const { upstreamBody } = await dispatch(adapter, '/v1/alpha/search', {
      id: 'session',
      model: 'gpt-5',
      commands: {
        search_query: [{ q: 'documentation', domains: ['github.com'] }],
        open: [{ ref_id: 'turn0search0' }],
      },
      settings: { external_web_access: true },
    });
    expect(upstreamBody).toEqual({
      id: 'session',
      model: 'gpt-5',
      commands: {
        search_query: [{ q: 'documentation', domains: ['docs.github.com'] }],
        open: [{ ref_id: 'turn0search0' }],
      },
      settings: {
        external_web_access: true,
        filters: { allowed_domains: ['docs.github.com'] },
      },
    });
  });

  it.each([
    ['/v1/alpha/search', {
      input: 'sensitive query text',
      settings: { external_web_access: true },
    }],
    ['/v1/responses', {
      model: 'gpt-5',
      input: 'sensitive query text',
      tools: [{ type: 'web_search' }],
    }],
    ['/v1/responses', {
      model: 'gpt-5',
      input: 'sensitive query text',
      tools: [{ type: 'web_search_preview' }],
    }],
  ])('rejects disabled hosted web at %s without upstream dispatch', async (path, body) => {
    const adapter = createOpenAIAdapter({
      OPENAI_API_KEY: 'sk-test',
    });
    const { res, upstreamBody } = await dispatch(adapter, path, body);
    expect(https.request).not.toHaveBeenCalled();
    expect(upstreamBody).toBeNull();
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.objectContaining({
      'Content-Type': 'application/json',
    }));
    const payload = JSON.parse(res.end.mock.calls[0][0]);
    expect(payload.error.code).toBe('codex_hosted_web_disabled');
    expect(payload.error.message).not.toContain('sensitive query text');
  });

  it('leaves ordinary OpenAI requests exactly unchanged', async () => {
    const adapter = createOpenAIAdapter({
      OPENAI_API_KEY: 'sk-test',
      AWF_CODEX_HOSTED_WEB_POLICY: '{"enabled":false}',
    });
    const body = {
      model: 'gpt-5', input: 'ordinary request',
      tools: [{ type: 'function', name: 'exec_command', parameters: { type: 'object' } }],
    };
    expect((await dispatch(adapter, '/v1/responses', body)).upstreamBody).toEqual(body);
  });

  it.each([
    ['/v1/agent_sessions', { agent: { tools: [{ type: 'web_search' }] } }],
    ['/v1/agents/sessions/session-123', { input: 'continue' }],
    ['/v1/responses', { session_id: 'session-123', input: 'continue' }],
    ['/v1/responses', { agent: { tools: [{ type: 'web_search' }] } }],
    ['/v1/responses', { agent: { type: 'agent_reference', name: 'saved-agent' } }],
  ])('rejects opaque agent sessions at %s even with an enabled policy', async (path, body) => {
    const adapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test', AWF_CODEX_HOSTED_WEB_POLICY: POLICY });
    const { res } = await dispatch(adapter, path, body);
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('codex_hosted_web_policy_unsupported');
  });

  it.each([
    ['/gateway/v1/alpha/search', '', {}],
    ['/alpha/search', '/gateway/v1', {}],
    ['/gateway/v1/batches', '', {}],
    ['/batches', '/gateway/v1', {}],
    ['/gateway/v1/agent_sessions', '', {}],
    ['/agent_sessions', '/gateway/v1', {}],
  ])('classifies resolved upstream path %s with base %s', async (path, basePath, body) => {
    const adapter = createOpenAIAdapter({
      OPENAI_API_KEY: 'sk-test', OPENAI_API_TARGET: 'byok.example', OPENAI_API_BASE_PATH: basePath,
    });
    const { res } = await dispatch(adapter, path, body);
    expect(https.request).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
  });

  it.each(['search-service', 'my-search-deployment', 'text-search-embedding'])(
    'preserves ordinary BYOK model %s', async model => {
      const adapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test', OPENAI_API_TARGET: 'byok.example' });
      expect((await dispatch(adapter, '/v1/chat/completions', { model, messages: [] })).upstreamBody)
        .toEqual({ model, messages: [] });
    },
  );

  it('does not classify a search-preview model as implicit search on non-Chat endpoints', async () => {
    const adapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
    const body = { model: 'gpt-4o-search-preview', input: 'ordinary' };
    expect((await dispatch(adapter, '/v1/embeddings', body)).upstreamBody).toEqual(body);
  });

  it.each(['gpt-4o-search-preview', 'gpt-4o-mini-search-preview-2025-03-11', 'gpt-4o-search-preview-prod'])(
    'rejects known Chat search model %s', async model => {
      const adapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test' });
      const { res } = await dispatch(adapter, '/v1/chat/completions', { model, messages: [] });
      expect(https.request).not.toHaveBeenCalled();
      expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('codex_hosted_web_disabled');
    },
  );

  it.each([
    [undefined, 'codex_hosted_web_disabled'],
    [POLICY, 'codex_hosted_web_policy_unsupported'],
  ])('revalidates a model-substitution fallback with policy %s', async (policy, code) => {
    const previous = process.env.AWF_FALLBACK_MODELS;
    process.env.AWF_FALLBACK_MODELS = 'openai/gpt-4o-search-preview';
    try {
      const adapter = createOpenAIAdapter({ OPENAI_API_KEY: 'sk-test', AWF_CODEX_HOSTED_WEB_POLICY: policy });
      const calls = [];
      jest.spyOn(https, 'request').mockImplementation((_options, callback) => {
        const outgoing = makeProxyReq();
        calls.push({ outgoing, callback });
        return outgoing;
      });
      const req = makeReq('/v1/chat/completions');
      const res = makeRes();
      proxyRequest(req, res, 'api.openai.com', {}, 'openai', adapter.getBasePath(), adapter.getBodyTransform());
      req.emit('data', Buffer.from(JSON.stringify({ model: 'ordinary', messages: [] })));
      req.emit('end');
      await flushPromises();
      expect(calls).toHaveLength(1);
      const response = makeProxyRes(503);
      calls[0].callback(response);
      response.emit('data', Buffer.from('{"error":{"code":"server_error"}}'));
      response.emit('end');
      await flushPromises();
      expect(calls).toHaveLength(1);
      expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe(code);
    } finally {
      if (previous === undefined) delete process.env.AWF_FALLBACK_MODELS;
      else process.env.AWF_FALLBACK_MODELS = previous;
    }
  });
});
