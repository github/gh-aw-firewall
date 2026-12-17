import { parseLogLine } from './logs/log-parser';
import {
  canonicalSessionIdentifier, normalizeSessionEvidence, type SessionEvidenceKind,
} from './session-events';

const requestId = 'c075ef47-8bcc-4985-a42b-4fdc2394fd90';
const timestamp = '2026-12-04T00:00:00.000000002Z';
const delivery = {
  type: 'timeout', trigger: 'threshold', threshold: 90, conversation: '0123456789ab', first: false,
};

function data(kind: SessionEvidenceKind, value: unknown): Record<string, unknown> {
  return normalizeSessionEvidence(kind, value)[0].data;
}

describe('canonicalSessionIdentifier', () => {
  it.each([
    [42, '42'], [0, '0'], ['00042', '42'], ['000', '0'],
    ['90071992547409931234567890', '90071992547409931234567890'], [requestId, requestId],
    [Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)],
    [Number.MAX_SAFE_INTEGER + 1, undefined], [1.5, undefined], [NaN, undefined],
    [Infinity, undefined], [-1, undefined], ['-1', undefined], ['******', undefined],
    ['******example.com?token=secret', undefined],
  ])('projects %p to %p without rounding identifiers', (value, expected) => {
    expect(canonicalSessionIdentifier(value)).toBe(expected);
  });
});

describe('normalizeSessionEvidence', () => {
  it('projects both Squid formats without URLs, headers, or response content', () => {
    const parsed = parseLogLine(
      '1761074374.646 172.30.0.20:39748 api.github.com:443 140.82.114.22:443 1.1 CONNECT 200 TCP_TUNNEL:HIER_DIRECT api.github.com:443 "private agent"',
    );
    expect(normalizeSessionEvidence('http', parsed)).toEqual([{
      type: 'firewall.http_access', timestamp: 1761074374.646,
      data: { host: 'api.github.com:443', method: 'CONNECT', status: 200, decision: 'TCP_TUNNEL:HIER_DIRECT' },
    }]);
    expect(normalizeSessionEvidence('http', {
      timestamp, event: 'http_access', host: 'example.com', method: 'GET', status: 403,
      decision: 'TCP_DENIED', url: '******example.com/private?token=secret',
      response_body: 'secret', response_headers: { authorization: 'secret' }, bytes: 0, duration_ms: 0,
    })).toEqual([{
      type: 'firewall.http_access', timestamp,
      data: { host: 'example.com', method: 'GET', status: 403, decision: 'TCP_DENIED', bytes: 0, durationMs: 0 },
    }]);
    expect(data('http', { host: 'user:secret@example.com?secret', method: 'GET' })).toEqual({ method: 'GET' });
  });

  it('uses declared epoch units, preserves precise ISO clocks, and invents no missing clock', () => {
    expect(normalizeSessionEvidence('http', { ts: 1.234, status: 200 })[0].timestamp).toBe(1.234);
    expect(normalizeSessionEvidence('proxy', { ts: 1234, event: 'TRACK_START' })[0].timestamp).toBe(1234);
    expect(normalizeSessionEvidence('usage', { timestamp, input_tokens: 1 })[0].timestamp).toBe(timestamp);
    expect(normalizeSessionEvidence('usage', { timestamp: '2026-01-01', input_tokens: 1 })[0])
      .not.toHaveProperty('timestamp');
    expect(normalizeSessionEvidence('usage', { timestamp: '2026-02-30T00:00:00Z', input_tokens: 1 })[0])
      .not.toHaveProperty('timestamp');
    expect(normalizeSessionEvidence('usage', { timestamp: '2026-12-01T00:00:00', input_tokens: 1 })[0])
      .not.toHaveProperty('timestamp');
    expect(normalizeSessionEvidence('usage', { timestamp: '2024-02-29T00:00:00.00123+01:30', input_tokens: 1 })[0])
      .toHaveProperty('timestamp', '2024-02-29T00:00:00.00123+01:30');
    expect(normalizeSessionEvidence('proxy', { event: 'TRACK_END' })[0]).not.toHaveProperty('timestamp');
    expect(normalizeSessionEvidence('proxy', { ts: Infinity, event: 'TRACK_END' })[0])
      .not.toHaveProperty('timestamp');
  });

  it('projects canonical accounting and explicit attribution without inferring totals or purpose', () => {
    expect(data('usage', {
      timestamp, event: 'token_usage', request_id: requestId, provider: 'copilot', model: 'gpt-5.4',
      purpose: 'subagent', agent_name: 'reviewer/security', caller_source: 'caller_header',
      path: '/v1/chat/completions', x_initiator: 'agent', status: 200, duration_ms: 0,
      input_tokens: 100, output_tokens: 20, cache_read_tokens: 80, cache_write_tokens: 0,
      input_tokens_include_cache: false,
      reasoning_tokens: 3, ai_credits_this_response: 0, ai_credits_total: 1.5, premium_requests: 0,
      steering: { type: 'token', threshold: 80, message: 'secret' }, steering_delivery: delivery,
      streaming: true, response_bytes: 200, requested_endpoint: '/responses', prompt: 'secret',
      billing: { headers: 'secret' },
    })).toEqual({
      requestId, provider: 'copilot', model: 'gpt-5.4', purpose: 'subagent',
      agentName: 'reviewer/security', callerSource: 'caller_header', path: '/v1/chat/completions',
      xInitiator: 'agent', status: 200, durationMs: 0, aic: 0, totalAic: 1.5, premiumRequests: 0,
      steering: { type: 'token', threshold: 80 }, steeringDelivery: delivery,
      usage: {
        inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 80,
        cacheCreationInputTokens: 0, reasoningOutputTokens: 3, inputTokensIncludeCache: false,
      },
    });
    expect(data('usage', { input_tokens: 1 })).toEqual({ usage: { inputTokens: 1 } });
    expect(data('usage', {
      purpose: 'routing_classification', caller_source: 'awf', path: '/v1/decisions', output_tokens: 0,
    })).toEqual({
      purpose: 'routing_classification', callerSource: 'awf', path: '/v1/decisions', usage: { outputTokens: 0 },
    });
  });

  it('accepts canonical attribution and usage without mutating its source', () => {
    const source = {
      requestId: '00042', agentName: 'reviewer', callerSource: 'caller_header', purpose: 'subagent',
      steeringDelivery: { ...delivery, trigger: 'little_left', threshold: null, first: true },
      usage: { inputTokens: 0, outputTokens: 4, inputTokensIncludeCache: false },
    };
    const before = JSON.stringify(source);
    const projected = data('usage', source);
    expect(projected).toEqual({ ...source, requestId: '42' });
    expect(data('usage', JSON.parse(JSON.stringify(projected)))).toEqual(projected);
    expect(JSON.stringify(source)).toBe(before);
  });

  it.each([
    { type: 'token', threshold: 79 },
    { type: 'timeout', threshold: '90' },
    { type: 'unknown', threshold: 90 },
    { type: 'ai_credit', threshold: null },
    { type: { toString: 'not callable' }, threshold: 80 },
    { type: 'timeout', threshold: { toString: 'not callable' } },
    'timeout',
  ])('drops malformed steering notice %p', steering => {
    expect(data('usage', { input_tokens: 1, steering })).not.toHaveProperty('steering');
  });

  it.each([
    { ...delivery, type: 'token' }, { ...delivery, first: 1 },
    { ...delivery, conversation: 'private conversation' }, { ...delivery, threshold: null },
    { ...delivery, trigger: 'little_left' }, { ...delivery, trigger: 'private' },
  ])('drops malformed delivery %p', steering_delivery => {
    expect(data('usage', { input_tokens: 1, steering_delivery })).not.toHaveProperty('steeringDelivery');
  });

  it('omits unsafe counts and caller names, and strips API path queries and fragments', () => {
    expect(data('usage', {
      request_id: Number.MAX_SAFE_INTEGER + 1, input_tokens: Number.MAX_SAFE_INTEGER + 1,
      output_tokens: -1, cache_read_tokens: 1.5, duration_ms: Infinity, ai_credits_this_response: NaN,
      agent_name: 'x'.repeat(120), caller_source: 'unknown',
      path: '/v1/chat/completions?access_token=secret', provider: 'copilot',
    })).toEqual({ provider: 'copilot', path: '/v1/chat/completions' });
    expect(data('usage', { path: '/v1/responses#secret?private' })).toEqual({ path: '/v1/responses' });
    expect(data('usage', { provider: 'copilot', path: '//private/path?secret' })).toEqual({ provider: 'copilot' });
    expect(data('usage', { agent_name: 'x'.repeat(119) })).toEqual({ agentName: 'x'.repeat(119) });
  });

  it('withholds legacy OpenAI routing paths unless marked as logical requests', () => {
    expect(data('usage', {
      provider: 'openai', purpose: 'routing_classification',
      path: '/private/deployment/v1/decisions?secret=1',
    })).toEqual({ provider: 'openai', purpose: 'routing_classification' });
    expect(data('usage', {
      provider: 'openai', purpose: 'routing_classification',
      path: '/private/deployment/other', path_source: 'upstream',
    })).toEqual({ provider: 'openai', purpose: 'routing_classification' });
    expect(data('usage', {
      provider: 'openai', purpose: 'routing_classification',
      path: '/v1/decisions?secret=1', path_source: 'logical_request',
    })).toEqual({ provider: 'openai', purpose: 'routing_classification', path: '/v1/decisions' });
    expect(data('usage', {
      provider: 'openai', purpose: 'routing_classification',
      path: '/v1/decisions', path_source: 'canonical_endpoint',
    })).toEqual({ provider: 'openai', purpose: 'routing_classification', path: '/v1/decisions' });
    expect(data('usage', {
      provider: 'openai', purpose: 'routing_classification',
      path: '/v1/decisions?secret=1', path_source: 'canonical_endpoint',
    })).toEqual({ provider: 'openai', purpose: 'routing_classification', path: '/v1/decisions' });
    expect(data('usage', {
      provider: 'openai', purpose: 'routing_classification',
      path: '/private/systemone', path_source: 'canonical_endpoint',
    })).toEqual({ provider: 'openai', purpose: 'routing_classification' });
    expect(data('usage', { input_tokens_include_cache: true })).toEqual({
      usage: { inputTokensIncludeCache: true },
    });
  });

  it('projects the complete routing metadata table and only known nested fields', () => {
    const source = {
      _schema: 'model-routing/v0.23.1', stage: 'selection', purpose: 'routing_classification', attempt: 0,
      classifier_model: 'gpt-5-mini', classifier_effort: null, objective: 'balanced', provider: 'copilot',
      selected_id: 42, selected_model: 'gpt-5', selected_effort: 'high', selected_provider: 'copilot',
      wire_model: 'gpt-5', endpoint: '/responses', selection_source: 'fallback', fallback_reason: 'no_route',
      fallback_tier: 'standard', degraded_classification: false, degraded_reason: null,
      classifier_attempts: 0, eligible_choices: 0, catalogue_overlap: 0, latency_ms: 0, mode: 'balanced',
      labels: { task_type: 'implement', scope: 'local', task_complexity: 'easy', prompt: 'secret' },
      router: { name: 'router', version: '1.0', message: 'secret' },
      ranked_choices: [
        { id: '0007', model: 'gpt-5', effort: null, prediction: { text: 'secret' } },
        { model: 'gpt-5', effort: 'low', explanation: 'secret' },
      ],
      phase: 'primary', code: 'no_route', request_id: requestId, routed: 'deviated',
      deviations: ['model'], unavailable: [], requested_model: 'gpt-4', requested_effort: null,
      selected_endpoint: '/responses', requested_endpoint: '/v1/responses', upstream_endpoint: '/chat/completions',
      outcome: 'failed', status: 400, error_code: 'unsupported_model', error_type: 'invalid_request',
      error_source: 'upstream', detail: 'secret', method: 'POST', pathname: '/secret',
      conversation_sha256: 'a'.repeat(64), privateCandidate: { model: 'secret' },
    };
    const before = JSON.stringify(source);
    const projected = data('routing', source);
    expect(projected).toEqual({
      schema: 'model-routing/v0.23.1', stage: 'selection', purpose: 'routing_classification', attempt: 0,
      classifierModel: 'gpt-5-mini', classifierEffort: null, objective: 'balanced', provider: 'copilot',
      selectedId: '42', selectedModel: 'gpt-5', selectedEffort: 'high', selectedProvider: 'copilot',
      wireModel: 'gpt-5', endpoint: '/responses', selectionSource: 'fallback', fallbackReason: 'no_route',
      fallbackTier: 'standard', degradedClassification: false, degradedReason: null,
      classifierAttempts: 0, eligibleChoices: 0, catalogueOverlap: 0, latencyMs: 0, mode: 'balanced',
      labels: { task_type: 'implement', scope: 'local', task_complexity: 'easy' },
      router: { name: 'router', version: '1.0' },
      rankedChoices: [{ rank: 1, id: '7', model: 'gpt-5', effort: null }, { rank: 2, model: 'gpt-5', effort: 'low' }],
      phase: 'primary', code: 'no_route', requestId, routed: 'deviated', deviations: ['model'], unavailable: [],
      requestedModel: 'gpt-4', requestedEffort: null, selectedEndpoint: '/responses',
      requestedEndpoint: '/v1/responses', upstreamEndpoint: '/chat/completions', outcome: 'failed',
      status: 400, errorCode: 'unsupported_model', errorType: 'invalid_request', errorSource: 'upstream',
    });
    expect(data('routing', JSON.parse(JSON.stringify(projected)))).toEqual(projected);
    expect(JSON.stringify(source)).toBe(before);
  });

  it('preserves production-shaped objective records and legacy boolean routed observations', () => {
    expect(data('routing', {
      event: 'model_routing', stage: 'selection', objective: { goal: 'cost', mode: 'auto', task: 'secret' },
      selected_id: 'gpt-5/high', selected_model: 'gpt-5', selected_effort: 'high',
      classifier_model: null, classifier_effort: null, ranked_choices: null, routed: false,
    })).toEqual({
      stage: 'selection', objective: { goal: 'cost', mode: 'auto' }, selectedId: 'gpt-5/high',
      selectedModel: 'gpt-5', selectedEffort: 'high', classifierModel: null, classifierEffort: null, routed: false,
    });
  });

  it('retains ranked source order without truncating, deduplicating, or inferring missing metadata', () => {
    const ranked_choices = Array.from({ length: 300 }, (_, index) => ({ model: 'duplicate', id: index }));
    const projected = data('routing', { stage: 'selection', ranked_choices });
    const choices = projected.rankedChoices as Array<Record<string, unknown>>;
    expect(choices).toHaveLength(300);
    expect(choices[299]).toEqual({ rank: 300, model: 'duplicate', id: '299' });
    expect(projected).not.toHaveProperty('eligibleChoices');
    expect(data('routing', { stage: 'selection', ranked_choices: null })).toEqual({ stage: 'selection' });
    expect(data('routing', { stage: 'selection', ranked_choices: [] })).toEqual({ stage: 'selection', rankedChoices: [] });
    expect(data('routing', {
      stage: 'selection', selectionSource: 'private', fallbackReason: 'a private message',
      fallbackTier: 'private', errorCode: 'x'.repeat(65), errorType: 'secret message',
      errorSource: 'private', method: 'GET', pathname: '/secret', conversationSha256: 'secret',
    })).toEqual({ stage: 'selection' });
    expect(data('routing', { selectionSource: 'router', fallbackReason: null, fallbackTier: null }))
      .toEqual({ selectionSource: 'router', fallbackReason: null, fallbackTier: null });
  });

  it.each(['UPSTREAM_ERROR_RESPONSE', 'upstream_error_response'])('projects %s as identifier-only upstream errors', event => {
    expect(normalizeSessionEvidence('proxy', {
      ts: 1234, event, request_id: requestId, provider: 'copilot', model: 'gpt-5', status: 429,
      error_code: 'rate_limit', error_type: 'quota.exceeded', error_param: 'model',
      response_body: 'secret', response_headers: { authorization: 'secret' }, error: 'secret',
      endpoint: '/v1/responses?token=secret', message: 'secret',
    })).toEqual([{
      type: 'firewall.upstream_error', timestamp: 1234,
      data: { requestId, provider: 'copilot', model: 'gpt-5', httpStatus: 429,
        errorCode: 'rate_limit', errorType: 'quota.exceeded', errorParam: 'model' },
    }]);
    expect(data('proxy', {
      event, status: 400, error_code: 'secret text', error_type: 'a'.repeat(65), error_param: '/secret',
    })).toEqual({ httpStatus: 400 });
  });

  it('maps only fixed steering events and drops all generic free-form diagnostics', () => {
    expect(normalizeSessionEvidence('proxy', {
      event: 'timeout_steering', level: 'info', request_id: 12, threshold: null,
      trigger: 'little_left', conversation: null, message: 'secret', reason: 'secret',
    })).toEqual([{
      type: 'firewall.steering', data: {
        event: 'timeout_steering', level: 'info', requestId: '12', threshold: null,
        trigger: 'little_left', conversation: null,
      },
    }]);
    expect(normalizeSessionEvidence('proxy', {
      event: 'private_steering_failure', level: 'warn', status: 500, rid: '00012',
      message: 'secret', reason: 'secret', error: 'secret', provider: 'copilot', headers: {},
    })).toEqual([{
      type: 'firewall.event',
      data: { event: 'private_steering_failure', level: 'warn', status: 500, requestId: '12' },
    }]);
    expect(normalizeSessionEvidence('proxy', {
      timestamp, event: 'routing_classifier_anthropic_missing_text_stop_max_tokens',
      level: 'warn', status: 200, request_id: requestId,
      provider: 'anthropic', model: 'anthropic/claude-sonnet-5',
    })).toEqual([{
      type: 'firewall.event',
      timestamp,
      data: {
        event: 'routing_classifier_anthropic_missing_text_stop_max_tokens',
        level: 'warn',
        status: 200,
        requestId,
      },
    }]);
    expect(normalizeSessionEvidence('proxy', { event: 'token_usage', input_tokens: 0 })[0].type)
      .toBe('firewall.token_usage');
    expect(normalizeSessionEvidence('proxy', { event: 'model_routing', stage: 'request' })[0].type)
      .toBe('firewall.model_routing');
  });

  it.each([
    [{ event: 'adaptive_selection', data: { prompt: 'secret' } }, false],
    [{ type: 'firewall.routing_learning' }, false],
    [{ type: 'firewall.routing_learning' }, true],
    [{ type: 'firewall.adaptive_routing' }, true],
  ] as const)('projects %j receipts with only allowlisted metadata (envelope: %s)', (kind, enveloped) => {
    const pair = 'github-copilot/gpt-5@high';
    const receipt = {
      v: 2, workflow: 'pr-sous-chef',
      run: { id: '00045000000812', attempt: 1, prompt: 'secret' },
      generation: 'generation-1', mode: 'live', scope: 'repository', role: 'serve', explore_allowed: false,
      selected: pair, ordinary: pair, would: null, incumbent: { before: null, after: pair, private: 'secret' },
      costs: { [pair]: { credits: 0, basis: 'measured', tokens: 'secret' } },
      concurrency: { turn: false, in_flight: 0, capacity: null, private: 'secret' },
      reason: 'incumbent_chosen', pairs: [{ prompt: 'secret' }], detail: 'secret',
    };
    const source = { timestamp, ...kind, ...(enveloped ? { data: receipt } : receipt) };
    const before = JSON.stringify(source);
    expect(normalizeSessionEvidence('proxy', source)).toEqual([{
      type: 'firewall.adaptive_routing', timestamp, data: {
        v: 2, workflow: 'pr-sous-chef', run: { id: '45000000812', attempt: 1 },
        generation: 'generation-1', mode: 'live', scope: 'repository', role: 'serve', exploreAllowed: false,
        selected: pair, ordinary: pair, would: null, incumbent: { before: null, after: pair },
        costs: { [pair]: { credits: 0, basis: 'measured' } },
        concurrency: { turn: false, in_flight: 0, capacity: null }, reason: 'incumbent_chosen',
      },
    }]);
    expect(JSON.stringify(source)).toBe(before);
  });

  it.each(['firewall.routing_learning', 'firewall.adaptive_routing'])('retains valid millisecond clocks on %s envelopes', type => {
    const timestamp = 1761074374646;
    const source = { type, timestamp, data: { v: 2 } };
    expect(normalizeSessionEvidence('proxy', source)[0]).toHaveProperty('timestamp', timestamp);
    expect(normalizeSessionEvidence('proxy', { ...source, timestamp: -1 })[0]).not.toHaveProperty('timestamp');
  });

  it('drops unsafe adaptive IDs, malformed pairs, and unknown nested payloads', () => {
    expect(data('proxy', {
      event: 'adaptive_selection', v: 2, run: { id: Number.MAX_SAFE_INTEGER + 1, attempt: 1 },
      selected: 'private message', ordinary: 'copilot/model@high?token=private',
      mode: 'private', role: 'private', reason: 'private message',
      incumbent: { before: 'private message', after: null },
      costs: { private: { credits: 2, basis: 'measured' }, 'copilot/model@high': { credits: Infinity, basis: 'estimated' } },
      concurrency: { turn: true, in_flight: Number.MAX_SAFE_INTEGER + 1, capacity: 1 },
    })).toEqual({ v: 2, costs: {} });
  });

  it('projects current models.json provider snapshots, not targets or private metadata', () => {
    expect(normalizeSessionEvidence('inventory', {
      timestamp, providers: {
        copilot: { configured: true, models: ['gpt-5', 'gpt-5'], target: 'user:secret@example.com',
          model_metadata: [{ id: 'gpt-5', description: 'secret' }] },
        anthropic: { configured: false, models: null, target: null },
        openai: { configured: true, models: [] },
      }, model_aliases: { secret: 'private' },
    })).toEqual([{
      type: 'model.inventory', timestamp, data: { endpoints: [
        { provider: 'copilot', configured: true, models: ['gpt-5', 'gpt-5'], routingModels: [{ modelId: 'gpt-5' }] },
        { provider: 'anthropic', configured: false }, { provider: 'openai', configured: true, models: [] },
      ] },
    }]);
  });

  it('projects model_metadata from actual discovery snapshots using explicit capability fields', () => {
    expect(data('inventory', { providers: {
      copilot: { configured: true, models: ['gpt-5'], model_metadata: [{
        id: 'gpt-5', supportedEndpoints: ['/responses'], capabilities: {
          supports: { reasoning_effort: ['low', 'high'], private: 'secret' },
          limits: { max_context_window_tokens: 100000, private: 'secret' },
        }, pricing: { input: 5 }, displayName: 'secret', scope: { deployment: 'secret' },
      }] },
    } })).toEqual({ endpoints: [{
      provider: 'copilot', configured: true, models: ['gpt-5'], routingModels: [{
        modelId: 'gpt-5', supportedEndpoints: ['/responses'],
        supportedReasoningEfforts: ['low', 'high'], contextWindowTokens: 100000,
      }],
    }] });
    expect(data('inventory', { endpoints: [{
      provider: 'copilot', routing_models: null, model_metadata: [{ id: 'not-inherited' }],
    }] })).toEqual({ endpoints: [{ provider: 'copilot' }] });
  });

  it('projects reflect routing metadata, retains supplied empty lists, and is idempotent', () => {
    const source = {
      endpoints: [
        { provider: 'copilot', configured: true, models: ['gpt-5'], routing_models: [
          { model_id: 'gpt-5', supported_endpoints: ['/responses'], supported_reasoning_efforts: [],
            context_window_tokens: 100000, source: 'private', candidate_metadata_complete: true },
        ], base_url: '******example.com?token=secret', headers: {} },
        { provider: 'anthropic', configured: false, models: null, routing_models: null },
        { provider: 'openai', models: [], routing_models: [] },
      ], models_fetch_complete: false,
    };
    const before = JSON.stringify(source);
    const projected = data('inventory', source);
    expect(projected).toEqual({ endpoints: [
      { provider: 'copilot', configured: true, models: ['gpt-5'], routingModels: [
        { modelId: 'gpt-5', supportedEndpoints: ['/responses'], supportedReasoningEfforts: [], contextWindowTokens: 100000 },
      ] },
      { provider: 'anthropic', configured: false }, { provider: 'openai', models: [], routingModels: [] },
    ], modelsFetchComplete: false });
    expect(data('inventory', JSON.parse(JSON.stringify(projected)))).toEqual(projected);
    expect(JSON.stringify(source)).toBe(before);
  });

  it('inherits top-level routing metadata only when endpoint-local metadata is absent', () => {
    const projected = data('inventory', {
      endpoints: [{ provider: 'one' }, { provider: 'two', routing_models: null }],
      routing_models: [{ model_id: 'model', supported_reasoning_efforts: null, context_window_tokens: null }],
    });
    expect(projected).toEqual({ endpoints: [
      { provider: 'one', routingModels: [{ modelId: 'model' }] }, { provider: 'two' },
    ] });
  });

  it.each([
    { endpoints: {} }, { providers: [] }, { endpoints: [null] },
    { endpoints: [{ provider: '' }] }, { endpoints: [{ provider: 'copilot', configured: 'true' }] },
    { endpoints: [{ provider: 'copilot', models: null }] },
    { endpoints: [{ provider: 'copilot', models: ['valid', ''] }] },
    { endpoints: [{ provider: 'copilot', models: ['valid', 42] }] },
    { endpoints: [{ provider: 'copilot', routing_models: {} }] },
    { endpoints: [{ provider: 'copilot', routing_models: [{ model_id: 'm', supported_reasoning_efforts: ['private text'] }] }] },
    { endpoints: [{ provider: 'copilot', routing_models: [{ model_id: 'm', context_window_tokens: 0 }] }] },
    { endpoints: [{ provider: 'copilot', routing_models: [{ model_id: 'm', context_window_tokens: Number.MAX_SAFE_INTEGER + 1 }] }] },
    { endpoints: [], models_fetch_complete: 0 },
  ])('rejects malformed inventory atomically: %p', value => {
    expect(normalizeSessionEvidence('inventory', value)).toEqual([]);
  });

  it('projects outcome fields without free-form details or manufactured status', () => {
    expect(data('outcome', {
      status: 'failed', wire_model: 'gpt-5', selected_endpoint: '/responses',
      effective_endpoint: '/chat/completions', effort: null, applied_effort: 'high',
      failure_code: 'upstream_rejected', detail: 'secret', errors: ['secret'],
    })).toEqual({
      status: 'failed', wireModel: 'gpt-5', selectedEndpoint: '/responses',
      effectiveEndpoint: '/chat/completions', effort: null, appliedEffort: 'high', failureCode: 'upstream_rejected',
    });
    expect(data('outcome', { wireModel: 'gpt-5' })).toEqual({ wireModel: 'gpt-5' });
  });

  it.each([null, undefined, [], 42, 'private text'])('ignores malformed source %p', value => {
    for (const kind of ['http', 'proxy', 'usage', 'routing', 'inventory', 'outcome'] as const) {
      expect(normalizeSessionEvidence(kind, value)).toEqual([]);
    }
  });

  it('does not coerce malformed JSON event metadata', () => {
    expect(normalizeSessionEvidence('proxy', { event: { toString: 'not callable' } })).toEqual([]);
  });
});
