'use strict';

/**
 * End-to-end coverage for the Claude hosted-web policy inside the Anthropic
 * adapter and the proxy request pipeline.
 *
 * These tests assert the exact JSON body a mock Anthropic endpoint observes —
 * not just helper return values — and that fail-closed policy violations are
 * surfaced as structured API-proxy errors before any upstream dispatch.
 */

const https = require('https');
const {
  makeReq,
  makeRes,
  makeProxyReq,
  setupServerTestEnv,
  flushPromises,
} = require('./test-helpers/server-mock-factories');

const { createAnthropicAdapter } = require('./providers/anthropic');

let proxyRequest;

setupServerTestEnv(() => {
  ({ proxyRequest } = require('./server'));
  return { proxyRequest };
});

const ALLOW_POLICY_ENV = JSON.stringify({
  enabled: true,
  mode: 'allow',
  domains: ['docs.github.com'],
  maxUses: 5,
});

function messagesBody(tools) {
  return {
    model: 'claude-sonnet-4',
    messages: [{ role: 'user', content: 'find something' }],
    ...(tools ? { tools } : {}),
  };
}

/**
 * Drive one request through proxyRequest with the adapter's composed body
 * transform and return the upstream body (or the client-facing rejection).
 */
async function dispatch(bodyTransform, body) {
  const upstreamRequest = makeProxyReq();
  jest.spyOn(https, 'request').mockImplementation(() => upstreamRequest);

  const req = makeReq('/v1/messages');
  const res = makeRes();
  proxyRequest(req, res, 'api.anthropic.com', { 'x-api-key': 'sk-ant-test' }, 'anthropic', '', bodyTransform);
  req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
  req.emit('end');
  await flushPromises();

  const written = upstreamRequest.write.mock.calls[0];
  return {
    res,
    upstreamBody: written ? JSON.parse(written[0].toString('utf8')) : null,
  };
}

describe('Claude hosted-web policy through the Anthropic adapter', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('fails sidecar startup when the serialized internal policy is invalid', () => {
    expect(() => createAnthropicAdapter({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      AWF_CLAUDE_HOSTED_WEB_POLICY: '{"enabled":true,"mode":"allow"}',
    })).toThrow(/AWF_CLAUDE_HOSTED_WEB_POLICY/);
  });

  it.each(['web_search_20250305', 'web_fetch_20250910', 'web_search_future', 'web_fetch'])(
    'rejects %s when no policy is configured', async type => {
    const adapter = createAnthropicAdapter({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    const { res, upstreamBody } = await dispatch(
      adapter.getBodyTransform(), messagesBody([{ type }]),
    );
    expect(upstreamBody).toBeNull();
    expect(https.request).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.any(Object));
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('claude_hosted_web_disabled');
  });

  it('forwards ordinary requests when no policy is configured, including BYOK targets', async () => {
    const adapter = createAnthropicAdapter({
      ANTHROPIC_API_KEY: 'sk-ant-test', ANTHROPIC_API_TARGET: 'byok.example',
    });
    const body = messagesBody([{ name: 'local_search', input_schema: { type: 'object' } }]);
    expect((await dispatch(adapter.getBodyTransform(), body)).upstreamBody).toEqual(body);
  });

  it('rejects hosted tools nested in batch entries when policy is omitted', async () => {
    const adapter = createAnthropicAdapter({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    const { res } = await dispatch(adapter.getBodyTransform(), {
      requests: [
        { custom_id: 'ordinary', params: messagesBody() },
        { custom_id: 'hosted', params: messagesBody([{ type: 'web_search_20250305' }]) },
      ],
    });
    expect(https.request).not.toHaveBeenCalled();
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('claude_hosted_web_disabled');
  });

  it('enforces explicit policy on every batch entry', async () => {
    const adapter = createAnthropicAdapter({
      ANTHROPIC_API_KEY: 'sk-ant-test', AWF_CLAUDE_HOSTED_WEB_POLICY: ALLOW_POLICY_ENV,
    });
    const ordinary = { custom_id: 'ordinary', params: messagesBody() };
    const { upstreamBody } = await dispatch(adapter.getBodyTransform(), {
      requests: [ordinary, {
        custom_id: 'hosted', params: messagesBody([{ type: 'web_fetch_20250910' }]),
      }],
    });
    expect(upstreamBody.requests[0]).toEqual(ordinary);
    expect(upstreamBody.requests[1].params.tools[0]).toEqual({
      type: 'web_fetch_20250910', allowed_domains: ['docs.github.com'], max_uses: 5,
    });
  });

  it('injects the configured allowlist into the upstream request body', async () => {
    const adapter = createAnthropicAdapter({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      AWF_CLAUDE_HOSTED_WEB_POLICY: ALLOW_POLICY_ENV,
    });

    const { upstreamBody } = await dispatch(
      adapter.getBodyTransform(),
      messagesBody([{ type: 'web_search_20250305', name: 'web_search' }]),
    );

    expect(upstreamBody.tools).toEqual([
      {
        type: 'web_search_20250305',
        name: 'web_search',
        allowed_domains: ['docs.github.com'],
        max_uses: 5,
      },
    ]);
  });

  it('leaves an ordinary Messages request untouched', async () => {
    const adapter = createAnthropicAdapter({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      AWF_CLAUDE_HOSTED_WEB_POLICY: ALLOW_POLICY_ENV,
    });

    const body = messagesBody();
    const { upstreamBody } = await dispatch(adapter.getBodyTransform(), body);

    expect(upstreamBody).toEqual(body);
  });

  it('survives the Anthropic prompt-cache transform (policy cannot be undone)', async () => {
    const adapter = createAnthropicAdapter({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      AWF_ANTHROPIC_AUTO_CACHE: '1',
      AWF_CLAUDE_HOSTED_WEB_POLICY: ALLOW_POLICY_ENV,
    });

    const { upstreamBody } = await dispatch(
      adapter.getBodyTransform(),
      messagesBody([{ type: 'web_fetch_20250910', allowed_domains: ['docs.github.com', 'evil.example'] }]),
    );

    const hostedTool = upstreamBody.tools.find(tool => tool.type === 'web_fetch_20250910');
    expect(hostedTool.allowed_domains).toEqual(['docs.github.com']);
    // The cache transform still ran (it adds a cache breakpoint to the tools tail).
    expect(hostedTool.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' });
  });

  it.each(['web_search_20250305', 'web_fetch_20250910'])(
    'rejects disabled %s before upstream dispatch', async type => {
    const adapter = createAnthropicAdapter({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      AWF_CLAUDE_HOSTED_WEB_POLICY: '{"enabled":false}',
    });

    const { res, upstreamBody } = await dispatch(
      adapter.getBodyTransform(),
      messagesBody([{ type, name: type.startsWith('web_search') ? 'web_search' : 'web_fetch' }]),
    );

    expect(upstreamBody).toBeNull();
    expect(https.request).not.toHaveBeenCalled();
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.objectContaining({
      'Content-Type': 'application/json',
    }));
    const payload = JSON.parse(res.end.mock.calls[0][0]);
    expect(payload.error.code).toBe('claude_hosted_web_disabled');
    expect(payload.error.message).not.toContain('find something');
    },
  );

  it('rejects an empty allowlist intersection before upstream dispatch', async () => {
    const adapter = createAnthropicAdapter({
      ANTHROPIC_API_KEY: 'sk-ant-test',
      AWF_CLAUDE_HOSTED_WEB_POLICY: ALLOW_POLICY_ENV,
    });

    const { res, upstreamBody } = await dispatch(
      adapter.getBodyTransform(),
      messagesBody([{ type: 'web_search_20250305', allowed_domains: ['evil.example'] }]),
    );

    expect(upstreamBody).toBeNull();
    expect(res.writeHead).toHaveBeenCalledWith(403, expect.objectContaining({
      'Content-Type': 'application/json',
    }));
    expect(JSON.parse(res.end.mock.calls[0][0]).error.code).toBe('claude_hosted_web_empty_intersection');
  });
});
