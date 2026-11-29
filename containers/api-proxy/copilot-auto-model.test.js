const { createCopilotAdapter } = require('./providers/copilot');
const { createBodyHandler } = require('./body-handler');

function parseBody(body) {
  return JSON.parse(body.toString('utf8'));
}

describe('Copilot auto model handling', () => {
  const { transformRequestBody } = createBodyHandler({ handleRequestError() {}, otel: {} });

  async function transform(adapter, model, url = '/chat/completions') {
    const body = Buffer.from(JSON.stringify({ model, messages: [] }));
    const req = { method: 'POST', url };
    const result = await transformRequestBody(body, 'copilot', req, 'req-1', adapter.getBodyTransform());
    return parseBody(result.body);
  }

  it.each(['auto', 'copilot/auto'])('omits %s on Pi-style chat completions', async (model) => {
    const adapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'test-token' });

    expect(await transform(adapter, model)).toEqual({ messages: [] });
  });

  it('strips the redundant provider prefix but preserves auto on Codex Responses requests', async () => {
    const adapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'test-token' });
    const body = Buffer.from(JSON.stringify({
      model: 'copilot/auto',
      input: 'Hello',
    }));

    const result = await transformRequestBody(
      body,
      'copilot',
      { method: 'POST', url: '/responses' },
      'req-codex-auto',
      adapter.getBodyTransform(),
    );

    expect(parseBody(result.body)).toEqual({ model: 'auto', input: 'Hello' });
  });

  it('strips the redundant provider prefix and preserves parameterized auto on Codex Responses requests', async () => {
    const adapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'test-token' });
    const body = Buffer.from(JSON.stringify({
      model: 'copilot/auto?effort=high',
      input: 'Hello',
    }));

    const result = await transformRequestBody(
      body,
      'copilot',
      { method: 'POST', url: '/responses' },
      'req-codex-auto-effort',
      adapter.getBodyTransform(),
    );

    expect(parseBody(result.body)).toEqual({ model: 'auto?effort=high', input: 'Hello' });
  });

  it('preserves concrete models', async () => {
    const adapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'test-token' });

    expect(await transform(adapter, 'gpt-5.3-codex')).toEqual({
      model: 'gpt-5.3-codex',
      messages: [],
    });
  });

  it('preserves auto for custom BYOK targets', async () => {
    const adapter = createCopilotAdapter({
      COPILOT_PROVIDER_API_KEY: 'test-key',
      COPILOT_API_TARGET: 'router.example.com',
    });

    expect(await transform(adapter, 'auto')).toEqual({ model: 'auto', messages: [] });
  });

  it('preserves auto on the dedicated Copilot auto endpoint', async () => {
    const adapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'test-token' });

    expect(await transform(adapter, 'auto', '/auto')).toEqual({ model: 'auto', messages: [] });
  });

  it.each([
    ['/models/session', '2025-07-16'],
    ['/models/session/intent', '2025-07-16'],
    ['/auto', '2026-08-01'],
  ])('preserves the control payload and injects trusted auth for %s', async (url, apiVersion) => {
    const adapter = createCopilotAdapter({ COPILOT_GITHUB_TOKEN: 'test-token' });
    const req = { method: 'POST', url, headers: { authorization: 'agent-placeholder' } };
    const payload = { model: 'auto', session_id: 'session-1', intent: 'test', auto_tier: 'balance' };
    const result = await transformRequestBody(
      Buffer.from(JSON.stringify(payload)),
      'copilot',
      req,
      'req-auto-control',
      adapter.getBodyTransform(),
    );

    expect(parseBody(result.body)).toEqual(payload);
    expect(adapter.getAuthHeaders(req)).toMatchObject({
      Authorization: ['Bearer', 'test-token'].join(' '),
      'X-GitHub-Api-Version': apiVersion,
    });
  });
});
