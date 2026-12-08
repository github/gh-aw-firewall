'use strict';

const { only, present, featureFor } = require('./shared');

function checkReasoning(body, { messages, responses, add, use }) {
  if (responses && present(body, 'reasoning')) {
    use('reasoning_fields');
    if (!only(body.reasoning, ['effort']) ||
        (body.reasoning.effort !== undefined && typeof body.reasoning.effort !== 'string')) {
      add('reasoning_fields', 'reasoning_unsupported');
    }
  }
  if (!responses && present(body, 'reasoning_effort')) {
    use('reasoning_fields');
    if (messages || typeof body.reasoning_effort !== 'string') add('reasoning_fields', 'reasoning_unsupported');
  }
}

function checkStateful(body, { responses, add }) {
  if (responses) {
    if (body.instructions !== undefined && typeof body.instructions !== 'string') add('message_roles', 'condition_unverified', false);
    for (const key of ['metadata', 'truncation', 'previous_response_id', 'include', 'prompt_cache_key']) {
      if (body[key] !== undefined && body[key] !== null && body[key] !== false) {
        add(featureFor(key), 'stateful_unsupported');
      }
    }
    if (present(body, 'store') && body.store !== false) add('stateful_fields', 'stateful_unsupported');
  }
}

module.exports = { checkReasoning, checkStateful };
