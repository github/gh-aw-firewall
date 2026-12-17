import Ajv from 'ajv';
import schema from './fixtures/unified-session.schema.json';
import { normalizeSessionEvidence, type SessionEvidenceKind } from './session-events';

/*
 * Vendored schema license:
 * MIT License
 *
 * Copyright GitHub, Inc.
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
// Exact generated upstream schema:
// github/gh-aw@69e3b1b1f4664dba94012bbdd8fa3f0b27f34208 (UAS v2.20.2):
// docs/public/schemas/unified-session.schema.json
// Source fragments have no collector-owned session.format header (T-UAS-064).
const validate = new Ajv({ strict: false }).compile({
  ...schema.items, definitions: schema.definitions,
});

const adaptiveReceipt = {
  v: 2, workflow: 'pr-sous-chef', run: { id: '45000000812', attempt: 1 },
  generation: null, mode: 'observe', scope: null, role: 'ordinary', exploreAllowed: false,
  selected: 'github-copilot/gpt-5@high', ordinary: 'github-copilot/gpt-5@high', would: null,
  incumbent: { before: null, after: 'github-copilot/gpt-5@high' },
  costs: { 'github-copilot/gpt-5@high': { credits: 0.1, basis: 'estimated' } },
  concurrency: { turn: false, in_flight: 0, capacity: null }, reason: 'summary_missing',
};

const examples: Array<[SessionEvidenceKind, unknown, string]> = [
  ['http', { host: 'github.com', method: 'CONNECT', status: 200, decision: 'TCP_TUNNEL' }, 'firewall.http_access'],
  ['usage', {
    provider: 'copilot', model: 'gpt-5', request_id: '00042', purpose: 'subagent',
    agent_name: 'reviewer', caller_source: 'caller_header', path: '/responses', x_initiator: 'agent',
    input_tokens: 10, output_tokens: 5, cache_read_tokens: 2, cache_write_tokens: 1, reasoning_tokens: 1,
    steering: { type: 'token', threshold: 90 },
    steering_delivery: { type: 'timeout', trigger: 'threshold', threshold: 90, conversation: null, first: true },
  }, 'firewall.token_usage'],
  ['routing', {
    stage: 'selection', selection_source: 'fallback', fallback_reason: 'no_route', fallback_tier: 'premium',
    ranked_choices: [{ id: 1, model: 'gpt-5', effort: null }], classifier_attempts: 0, selected_id: 1,
    selected_endpoint: '/responses', requested_endpoint: '/v1/responses', upstream_endpoint: '/responses',
    eligible_choices: 1, catalogue_overlap: 0, error_code: 'rejected', error_source: 'upstream',
  }, 'firewall.model_routing'],
  ['proxy', {
    event: 'UPSTREAM_ERROR_RESPONSE', request_id: 'request-1', provider: 'copilot', model: 'gpt-5', status: 400,
    error_code: 'invalid_request', error_type: 'provider_error', error_param: 'model',
  }, 'firewall.upstream_error'],
  ['proxy', {
    event: 'ai_credit_steering', level: 'info', request_id: 'request-1', threshold: null,
    trigger: 'little_left', conversation: '0123456789ab',
  }, 'firewall.steering'],
  ['proxy', {
    event: 'token_steering', level: 'info', request_id: 'request-2', threshold: 50,
    trigger: 'threshold', conversation: '0123456789ab', output_tokens: 9133, output_cap: 16000,
  }, 'firewall.steering'],
  ['proxy', {
    event: 'token_steering', level: 'info', request_id: 'request-3', threshold: null,
    trigger: 'hit', conversation: '0123456789ab',
  }, 'firewall.steering'],
  ['proxy', { event: 'TRACK_END', level: 'info', status: 200, rid: 'request-1' }, 'firewall.event'],
  ['proxy', {
    event: 'routing_classifier_anthropic_missing_text_stop_max_tokens',
    level: 'warn', status: 200, request_id: 'request-1', provider: 'anthropic', model: 'anthropic/claude-sonnet-5',
  }, 'firewall.event'],
  ['outcome', { status: 'completed', wire_model: 'gpt-5', effective_endpoint: '/responses', effort: null }, 'model_routing.outcome'],
  ['inventory', {
    endpoints: [{ provider: 'copilot', configured: true, models: ['gpt-5'], routing_models: [
      { model_id: 'gpt-5', supported_endpoints: ['/responses'], supported_reasoning_efforts: ['high'],
        context_window_tokens: 100000 },
    ] }], models_fetch_complete: true,
  }, 'model.inventory'],
  ['proxy', { event: 'adaptive_selection', ...adaptiveReceipt }, 'firewall.adaptive_routing'],
  ['proxy', { type: 'firewall.routing_learning', data: adaptiveReceipt }, 'firewall.adaptive_routing'],
];

describe('pinned UAS v2.20.2 schema conformance', () => {
  it.each(examples)('validates %s evidence as %s', (kind, source, type) => {
    const events = normalizeSessionEvidence(kind, source);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe(type);
    const wrapped = {
      ...events[0], provenance: { component: 'firewall', phase: 'agent', path: 'source.jsonl', index: 0 },
    };
    expect({ valid: validate(wrapped), errors: validate.errors }).toEqual({ valid: true, errors: null });
  });

  it('rejects unknown data properties, invalid accounting, and missing provenance', () => {
    const base = {
      type: 'firewall.token_usage',
      provenance: { component: 'firewall', phase: 'agent', path: 'token-usage.jsonl', index: 0 },
    };
    expect(validate({ ...base, data: { input_tokens: 1 } })).toBe(false);
    expect(validate({ ...base, data: { usage: { inputTokens: Number.MAX_SAFE_INTEGER + 1 } } })).toBe(false);
    expect(validate({ ...base, type: 'firewall.adaptive_routing', data: { prompt: 'private' } })).toBe(false);
    expect(validate({ type: base.type, data: {} })).toBe(false);
  });

  it('covers the eight core families and adaptive routing, without a generated format header', () => {
    expect(new Set(examples.map(([, , type]) => type)).size).toBe(9);
    expect(examples.some(([, , type]) => type === 'session.format')).toBe(false);
  });
});
