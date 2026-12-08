'use strict';

const { object, nonempty, positive, only, present } = require('./shared');

function checkTransport(body, { messages, responses, add, use, nested }) {
  const format = responses ? body.text?.format : body.response_format;
  if (responses && present(body, 'text')) nested(body.text, ['format'], 'structured_output');
  if (format !== undefined && format !== null) {
    use('structured_output');
    if (messages && only(format, ['type']) && format.type === 'text') {
      // Existing transport no-op, not JSON enforcement.
    } else if (messages) add('structured_output', 'translator_rejected');
    else if (format.type === 'json_object') {
      if (!only(format, ['type'])) add('structured_output', 'structured_output_invalid');
    } else if (format.type === 'json_schema') {
      const spec = responses ? format : format.json_schema;
      if ((!responses && !only(format, ['type', 'json_schema'])) ||
          !only(spec, responses ? ['type', 'name', 'schema', 'strict'] : ['name', 'schema', 'strict']) ||
          !nonempty(spec?.name) || !object(spec?.schema) ||
          (spec.strict !== undefined && typeof spec.strict !== 'boolean')) {
        add('structured_output', 'structured_output_invalid');
      }
    } else add('structured_output', 'structured_output_invalid');
  }
  const limitKeys = responses ? ['max_output_tokens'] : ['max_tokens', 'max_completion_tokens'];
  use('token_limits');
  for (const key of limitKeys) if (present(body, key) && !positive(body[key])) add('token_limits', 'token_limit_invalid');
  if (messages) {
    if (present(body, 'temperature') && (typeof body.temperature !== 'number' ||
        body.temperature < 0 || body.temperature > 1)) add('unknown_fields', 'sampling_altered');
    if (present(body, 'stop') && !(typeof body.stop === 'string' ||
        Array.isArray(body.stop) && body.stop.every(value => typeof value === 'string'))) {
      add('unknown_fields', 'sampling_altered');
    }
    if (present(body, 'user') && !nonempty(body.user)) add('unknown_fields', 'condition_unverified', false);
  }
  for (const key of ['temperature', 'top_p']) {
    if (present(body, key) && (typeof body[key] !== 'number' || !Number.isFinite(body[key]))) {
      add('unknown_fields', 'condition_unverified', false);
    }
  }
  if (present(body, 'stream')) {
    use('streaming');
    if (typeof body.stream !== 'boolean') add('streaming', 'condition_unverified', false);
  }
  if (present(body, 'stream_options')) {
    use('transport_fields');
    if (!only(body.stream_options, ['include_usage']) ||
        (present(body.stream_options || {}, 'include_usage') && typeof body.stream_options.include_usage !== 'boolean')) {
      add('transport_fields', 'stream_options_invalid');
    }
  }
}

function checkTransportTail(body, { messages, add }) {
  if (present(body, 'n') && body.n !== 1) add('transport_fields', 'translator_rejected');
  if (messages && present(body, 'logprobs') && body.logprobs !== false) add('transport_fields', 'translator_rejected');
}

module.exports = { checkTransport, checkTransportTail };
