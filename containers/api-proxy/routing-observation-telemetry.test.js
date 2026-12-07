'use strict';

const zlib = require('zlib');
const {
  endpointFor,
  parseEncodedErrorBody,
  rememberErrorFields,
  requestErrorFields,
  requestTelemetry,
  telemetryModel,
} = require('./routing-observation-telemetry');

const selection = { provider: 'copilot', choice: { effort: 'low' }, wire_model: 'gpt-test' };
const req = { method: 'POST' };
const adapter = { name: 'copilot' };

describe('routing request telemetry', () => {
  it('distinguishes an unobserved body from a matching or deviating request', () => {
    expect(requestTelemetry(req, '/responses', adapter, selection)).toMatchObject({
      routed: 'unobserved', unavailable: ['model', 'effort'], deviations: [],
    });
    expect(requestTelemetry(req, '/v1/responses', adapter, selection,
      Buffer.from(JSON.stringify({ model: 'gpt-test', reasoning: { effort: 'low' } })))).toMatchObject({
      routed: 'as_selected', requested_model: 'gpt-test', requested_effort: 'low',
    });
    expect(requestTelemetry(req, '/chat/completions', adapter, selection,
      Buffer.from(JSON.stringify({ model: 'other', reasoning_effort: 'invalid' })))).toMatchObject({
      routed: 'deviated', deviations: ['model', 'effort', 'endpoint'], requested_effort: null,
    });
    expect(requestTelemetry(req, '/responses', adapter, selection, Buffer.from('not json')))
      .toMatchObject({ routed: 'deviated', deviations: ['model', 'effort'] });
  });

  it('normalizes endpoints and restricts recorded model values', () => {
    expect(endpointFor('/v1/messages')).toBe('/v1/messages');
    expect(endpointFor('/v1/chat/completions')).toBe('/chat/completions');
    expect(endpointFor('/other')).toBeNull();
    expect(telemetryModel('x'.repeat(201))).toHaveLength(200);
    expect(telemetryModel('bad model')).toBeNull();
  });

  it('bounds decoded error bodies and retains the first error identifiers', () => {
    const body = { error: { code: 'first', type: 'upstream_error' } };
    expect(parseEncodedErrorBody(zlib.gzipSync(JSON.stringify(body)), ' GZIP ')).toEqual(body);
    expect(parseEncodedErrorBody(Buffer.from('{}'), 'unknown')).toBeNull();
    expect(() => parseEncodedErrorBody(zlib.gzipSync('x'.repeat(16_385)), 'gzip')).toThrow();
    const state = {};
    rememberErrorFields(state, body);
    rememberErrorFields(state, { error: { code: 'second' } });
    expect(requestErrorFields(null, state.errorFields)).toEqual({
      error_code: 'first', error_type: 'upstream_error', error_source: 'upstream',
    });
    expect(requestErrorFields({ code: 'local' }, state.errorFields)).toEqual({
      error_code: 'local', error_source: 'awf',
    });
  });
});
