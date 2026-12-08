'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { REVISION, FEATURES, CONTRACTS } = require('./index');
const { translateChatRequest, translateResponsesRequest } = require('../wire-api-compat');
const { chatRequestToAnthropic } = require('../anthropic-chat-compat');
const { assessReasoningEffort } = require('../catalogue-contract/reasoning');
const { object, featureFor, nested } = require('./rules/shared');
const { checkMessages } = require('./rules/message-parts');
const { checkTools } = require('./rules/tools');
const { checkTransport, checkTransportTail } = require('./rules/transport');
const { checkReasoning, checkStateful } = require('./rules/reasoning-stateful');

const ASSESSMENT_REVISION = 'awf-fallback-assessment-v1';
const CONTRACT_DIGEST = 'a2a8dc2ebdd05e34126456a965608906305dd1f926c4e6c3106625df069f1ae4';
const REASON_CODES = Object.freeze([
  'assessment_limit', 'request_shape_unverified', 'direction_unimplemented', 'implementation_drift',
  'condition_unverified', 'unknown_required_feature', 'unknown_nested_field', 'translator_rejected', 'request_build_failed',
  'role_priority_loss', 'turn_boundary_loss', 'content_loss', 'refusal_loss',
  'tool_shape_invalid', 'tool_choice_invalid', 'parallel_enablement_unverified',
  'structured_output_invalid', 'image_fields_lost', 'modality_unsupported', 'stateful_unsupported',
  'reasoning_unsupported', 'cache_controls_unverified', 'token_limit_invalid', 'sampling_altered',
  'stream_options_invalid', 'response_requirement_unverified', 'response_usage_unavailable',
  'reasoning_effort_required', 'reasoning_effort_forbidden', 'reasoning_effort_unsupported',
  'reasoning_automatic_requires_known_support', 'reasoning_future_effort_not_selectable',
  'reasoning_direct_unknown_passthrough', 'reasoning_effort_accepted',
]);
const PROTOCOLS = new Set(['chat_completions', 'responses', 'anthropic_messages']);
const TRANSLATORS = Object.freeze({
  'chat-to-responses-request': translateChatRequest,
  'responses-to-chat-request': translateResponsesRequest,
  'chat-to-messages-request': chatRequestToAnthropic,
});

// Validate the shipped bytes once, not during assessment or reflection. A running
// process holds these implementations; a stale contract cannot authorize them.
const implementationsMatch = (() => {
  try {
    return REVISION === 'awf-directed-protocol-v1' &&
      createHash('sha256').update(JSON.stringify(CONTRACTS)).digest('hex') === CONTRACT_DIGEST &&
      CONTRACTS.flatMap(contract => [
        contract.implementation, ...(contract.implementation.dependencies || []),
      ]).every(implementation => createHash('sha256')
        .update(fs.readFileSync(path.join(__dirname, '..', implementation.file)))
        .digest('hex') === implementation.sha256);
  } catch {
    return false;
  }
})();

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

function bounded(value, seen = new Set(), budget = { left: 8192 }, depth = 0) {
  if (--budget.left < 0 || depth > 32) return false;
  if (!value || typeof value !== 'object') return true;
  if (seen.has(value)) return false;
  if (Array.isArray(value) && value.length > budget.left) return false;
  seen.add(value);
  const values = Object.values(value);
  const result = values.length <= budget.left &&
    values.every(item => bounded(item, seen, budget, depth + 1));
  seen.delete(value);
  return result;
}

function checkRequest(body, contract, add, use) {
  const messages = contract.target === 'anthropic_messages';
  const responses = contract.source === 'responses';
  const context = { messages, responses, add, use,
    nested: (value, keys, feature = 'unknown_fields') => nested(value, keys, feature, add) };
  checkMessages(body, context);
  checkTools(body, context);
  checkTransport(body, context);
  checkReasoning(body, context);
  const topKeys = responses
    ? ['model', 'input', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning',
      'max_output_tokens', 'stream', 'temperature', 'top_p', 'text', 'service_tier', 'store',
      'metadata', 'truncation', 'previous_response_id', 'include', 'prompt_cache_key']
    : ['model', 'messages', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning_effort',
      'max_tokens', 'max_completion_tokens', 'stream', 'stream_options', 'temperature', 'top_p',
      'response_format', 'service_tier', 'n', ...(messages ? ['stop', 'user', 'logprobs'] : [])];
  for (const key of Object.keys(body)) {
    if (!topKeys.includes(key)) {
      const ignoredNull = messages && (body[key] === null || body[key] === undefined);
      add(featureFor(key), ignoredNull ? 'condition_unverified' : 'translator_rejected', !ignoredNull);
    }
  }
  checkStateful(body, context);
  checkTransportTail(body, context);
}

/**
 * Assess only automatic attempts. Native capability/availability is not proven
 * by passthrough, and unknown future return payloads remain unobserved.
 * No request content, arbitrary field names or deployment URLs leave this call.
 */
function assessRequestCompatibility({ body, source, target, candidate = {}, pins = {}, reasoning = null,
  requiredResponseFeatures = [], nativePassthrough = false } = {}) {
  const reasons = [];
  const features = new Set();
  const contracts = [];
  let status = 'compatible';
  const add = (feature, code, incompatible = true) => {
    features.add(feature);
    if (reasons.length < FEATURES.length && !reasons.some(reason => reason.feature === feature && reason.code === code)) {
      reasons.push({ feature, code });
    }
    if (incompatible) status = 'incompatible';
    else if (status === 'compatible') status = 'unverified';
  };
  const use = feature => features.add(feature);
  let parsed = body;
  if (Buffer.isBuffer(body)) {
    if (body.length > 10 * 1024 * 1024) {
      parsed = null;
      add('unknown_fields', 'assessment_limit', false);
    }
    else {
      try { parsed = JSON.parse(body.toString('utf8')); }
      catch { parsed = null; }
    }
  }
  const inspectable = object(parsed) && bounded(parsed);
  if (!object(parsed)) add('unknown_fields', 'request_shape_unverified', false);
  else if (!inspectable) add('unknown_fields', 'assessment_limit', false);
  if (!Array.isArray(requiredResponseFeatures) || requiredResponseFeatures.length > FEATURES.length) {
    add('unknown_fields', 'assessment_limit', false);
    requiredResponseFeatures = [];
  }
  if (requiredResponseFeatures.some(feature => !FEATURES.includes(feature))) {
    add('unknown_fields', 'unknown_required_feature', false);
  }
  let reasoningSummary = null;
  if (inspectable && reasoning) {
    const effort = source === 'responses' ? parsed.reasoning?.effort : source === 'anthropic_messages'
      ? parsed.output_config?.effort : parsed.reasoning_effort;
    const assessed = assessReasoningEffort(reasoning, effort, { automatic: effort !== undefined });
    const code = assessed.reasons[0].code;
    reasoningSummary = { support: reasoning.support, mode: reasoning.mode, code };
    if (!assessed.admitted) add('reasoning_fields', code,
      !['reasoning_automatic_requires_known_support', 'reasoning_future_effort_not_selectable'].includes(code));
  } else if (inspectable && (parsed.reasoning_effort !== undefined ||
      parsed.reasoning?.effort !== undefined || parsed.output_config?.effort !== undefined)) {
    add('reasoning_fields', 'reasoning_automatic_requires_known_support', false);
  }
  const passthrough = nativePassthrough === true && source === null && target === null;
  if ((!PROTOCOLS.has(source) || !PROTOCOLS.has(target)) && !passthrough) {
    add('unknown_fields', 'direction_unimplemented', false);
  }
  else if (source !== target && inspectable) {
    const steps = source === 'responses' && target === 'anthropic_messages'
      ? [['responses', 'chat_completions'], ['chat_completions', 'anthropic_messages']]
      : [[source, target]];
    let current = parsed;
    for (const [from, to] of steps) {
      const request = CONTRACTS.find(contract => contract.source === from && contract.target === to && contract.direction === 'request');
      const response = CONTRACTS.find(contract => contract.source === to && contract.target === from && contract.direction === 'return_response');
      if (!request || !response) { add('unknown_fields', 'direction_unimplemented'); break; }
      contracts.push(request, response);
      if (!implementationsMatch) { add('unknown_fields', 'implementation_drift', false); break; }
      checkRequest(current, request, add, use);
      try { current = TRANSLATORS[request.id](current); }
      catch { add('unknown_fields', 'translator_rejected'); break; }
      // Evaluate only pre-dispatch return requirements; event shape, terminal
      // content and counters cannot be verified until the provider responds.
      const required = ['message_text', 'finish_reasons', ...requiredResponseFeatures,
        ...(current.stream === true ? ['streaming'] : [])];
      for (const feature of required) {
        if (!FEATURES.includes(feature)) { add('unknown_fields', 'unknown_required_feature', false); continue; }
        const row = response.features.find(row => row.feature === feature);
        if (!row || ['unknown', 'rejected'].includes(row.status)) add(feature, 'response_requirement_unverified', false);
      }
      if (requiredResponseFeatures.includes('usage') && current.stream === true &&
          from === 'chat_completions' && to === 'responses' && parsed.stream_options?.include_usage !== true) {
        add('usage', 'response_usage_unavailable');
      }
    }
  }
  return freeze({
    status, reasons, features: [...features],
    source: PROTOCOLS.has(source) ? source : null, target: PROTOCOLS.has(target) ? target : null,
    revision: REVISION, assessmentRevision: ASSESSMENT_REVISION,
    contracts: contracts.map(({ id, revision, implementation }) => ({ id, revision, implementation: { ...implementation } })),
    candidate: { provider: candidate.provider, model: candidate.model },
    pins: { eligibilityRevision: pins.eligibilityRevision ?? null, catalogueRevision: pins.catalogueRevision ?? null },
    reasoning: reasoningSummary, returnConditions: source === target ? 'not_applicable' : 'provider_response_unobserved',
  });
}

module.exports = { ASSESSMENT_REVISION, REASON_CODES, assessRequestCompatibility };
