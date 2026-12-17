'use strict';

const { parseClassifierOutputJson, validateClassifierResult } = require('./routing-contract');
const { createRoutingError } = require('./routing-errors');

const CLASSIFIER_MESSAGE_OVERHEAD_TOKENS = 64;
const CLASSIFIER_OUTPUT_TOKENS = 512;
const CLASSIFIER_REASONING_OUTPUT_TOKENS = 2_048;
const ANTHROPIC_NON_LIMIT_STOP_REASONS = new Set([
  'end_turn', 'stop_sequence', 'tool_use', 'pause_turn', 'refusal', 'model_context_window_exceeded',
]);
const ANTHROPIC_REJECTION_EVENTS = Object.freeze({
  missing_text: Object.freeze({
    max_tokens: 'routing_classifier_anthropic_missing_text_stop_max_tokens',
    other: 'routing_classifier_anthropic_missing_text_stop_other',
    unknown: 'routing_classifier_anthropic_missing_text_stop_unknown',
  }),
  ambiguous_text: Object.freeze({
    max_tokens: 'routing_classifier_anthropic_ambiguous_text_stop_max_tokens',
    other: 'routing_classifier_anthropic_ambiguous_text_stop_other',
    unknown: 'routing_classifier_anthropic_ambiguous_text_stop_unknown',
  }),
  malformed_json: Object.freeze({
    max_tokens: 'routing_classifier_anthropic_malformed_json_stop_max_tokens',
    other: 'routing_classifier_anthropic_malformed_json_stop_other',
    unknown: 'routing_classifier_anthropic_malformed_json_stop_unknown',
  }),
  schema_rejected: Object.freeze({
    max_tokens: 'routing_classifier_anthropic_schema_rejected_stop_max_tokens',
    other: 'routing_classifier_anthropic_schema_rejected_stop_other',
    unknown: 'routing_classifier_anthropic_schema_rejected_stop_unknown',
  }),
});

function buildClassifierRequest(mapping, plan) {
  if (!mapping || typeof mapping.wireModel !== 'string' || !mapping.wireModel) {
    throw createRoutingError('routing_configuration_error', 'The classifier choice has no executable wire model');
  }
  if (!plan || typeof plan.system_prompt !== 'string' || !plan.system_prompt) {
    throw createRoutingError('routing_contract_error', 'The classifier plan has no system prompt');
  }
  if (typeof plan.prompt !== 'string') throw createRoutingError('routing_contract_error', 'The classifier plan prompt is invalid');
  if (mapping.protocol === 'responses') {
    const maxOutputTokens = mapping.effort === undefined ? CLASSIFIER_OUTPUT_TOKENS : CLASSIFIER_REASONING_OUTPUT_TOKENS;
    return Object.freeze({
      path: '/responses',
      body: Object.freeze({
        model: mapping.wireModel, instructions: plan.system_prompt,
        input: Object.freeze([Object.freeze({ role: 'user', content: plan.prompt })]),
        tools: Object.freeze([]), stream: false, max_output_tokens: maxOutputTokens,
        ...(mapping.effort === undefined ? {} : { reasoning: Object.freeze({ effort: mapping.effort }) }),
      }),
      outputAllowance: maxOutputTokens,
    });
  }
  if (mapping.protocol === 'chat-completions') {
    const maxOutputTokens = mapping.effort === undefined ? CLASSIFIER_OUTPUT_TOKENS : CLASSIFIER_REASONING_OUTPUT_TOKENS;
    return Object.freeze({
      path: '/chat/completions',
      body: Object.freeze({
        model: mapping.wireModel,
        messages: Object.freeze([
          Object.freeze({ role: 'system', content: plan.system_prompt }),
          Object.freeze({ role: 'user', content: plan.prompt }),
        ]),
        tools: Object.freeze([]), stream: false, max_tokens: maxOutputTokens,
        ...(mapping.effort === undefined ? {} : { reasoning_effort: mapping.effort }),
      }),
      outputAllowance: maxOutputTokens,
    });
  }
  if (mapping.protocol === 'messages') {
    const maxOutputTokens = mapping.effort === undefined ? CLASSIFIER_OUTPUT_TOKENS : CLASSIFIER_REASONING_OUTPUT_TOKENS;
    return Object.freeze({
      path: '/v1/messages',
      body: Object.freeze({
        model: mapping.wireModel,
        system: plan.system_prompt,
        messages: Object.freeze([Object.freeze({ role: 'user', content: plan.prompt })]),
        max_tokens: maxOutputTokens,
        ...(mapping.effort === undefined
          ? {}
          : { output_config: Object.freeze({ effort: mapping.effort }) }),
      }),
      outputAllowance: maxOutputTokens,
    });
  }
  throw createRoutingError('routing_configuration_error', 'The classifier choice uses an unverified protocol');
}

function preflightClassifierRequest(mapping, plan) {
  if (!Number.isInteger(mapping.contextWindow) || mapping.contextWindow <= 0) {
    throw createRoutingError('routing_configuration_error', 'The classifier choice has no authoritative context capacity');
  }
  const request = buildClassifierRequest(mapping, plan);
  // Serialized UTF-8 bytes conservatively exceed these payloads' token count;
  // the fixed allowance covers provider message framing.
  const promptTokensBound = Buffer.byteLength(JSON.stringify(request.body), 'utf8') + CLASSIFIER_MESSAGE_OVERHEAD_TOKENS;
  const requiredTokens = promptTokensBound + request.outputAllowance;
  return Object.freeze({ request, promptTokensBound, requiredTokens, eligible: requiredTokens <= mapping.contextWindow });
}

function parseProviderEnvelope(raw) {
  try {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
    const value = typeof text === 'string' ? JSON.parse(text) : text;
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function extractMessagesTextBlocks(response) {
  return (Array.isArray(response.content) ? response.content : [])
    .filter(item => item?.type === 'text' && typeof item.text === 'string')
    .map(item => item.text);
}

function extractClassifierOutput(protocol, raw) {
  const response = parseProviderEnvelope(raw);
  if (!response) return null;
  if (protocol === 'chat-completions') {
    const choices = response.choices;
    if (!Array.isArray(choices) || choices.length !== 1) return null;
    return typeof choices[0]?.message?.content === 'string' ? choices[0].message.content : null;
  }
  if (protocol === 'responses') {
    if (typeof response.output_text === 'string') return response.output_text;
    const outputTexts = [];
    for (const item of Array.isArray(response.output) ? response.output : []) {
      for (const content of Array.isArray(item?.content) ? item.content : []) {
        if (content?.type === 'output_text' && typeof content.text === 'string') outputTexts.push(content.text);
      }
    }
    return outputTexts.length === 1 ? outputTexts[0] : null;
  }
  if (protocol === 'messages') {
    const text = extractMessagesTextBlocks(response);
    return text.length === 1 ? text[0] : null;
  }
  return null;
}

function classifyAnthropicStopReason(response) {
  const stopReason = response?.stop_reason;
  if (stopReason === 'max_tokens') return 'max_tokens';
  if (typeof stopReason === 'string' && ANTHROPIC_NON_LIMIT_STOP_REASONS.has(stopReason)) return 'other';
  return 'unknown';
}

function diagnoseAnthropicClassifierRejection(raw) {
  let parsed;
  try {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : raw;
    parsed = typeof text === 'string' ? JSON.parse(text) : text;
  } catch {
    return ANTHROPIC_REJECTION_EVENTS.malformed_json.unknown;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return ANTHROPIC_REJECTION_EVENTS.missing_text.unknown;
  }
  const stopCategory = classifyAnthropicStopReason(parsed);
  const texts = extractMessagesTextBlocks(parsed);
  if (texts.length === 0) return ANTHROPIC_REJECTION_EVENTS.missing_text[stopCategory];
  if (texts.length > 1) return ANTHROPIC_REJECTION_EVENTS.ambiguous_text[stopCategory];
  if (texts[0].trim() === '') return ANTHROPIC_REJECTION_EVENTS.missing_text[stopCategory];
  const json = parseClassifierOutputJson(texts[0]);
  if (!json.ok) return ANTHROPIC_REJECTION_EVENTS.malformed_json[stopCategory];
  if (validateClassifierResult(json.value) !== null) return null;
  return ANTHROPIC_REJECTION_EVENTS.schema_rejected[stopCategory];
}

module.exports = {
  ANTHROPIC_REJECTION_EVENTS,
  CLASSIFIER_MESSAGE_OVERHEAD_TOKENS, CLASSIFIER_OUTPUT_TOKENS, CLASSIFIER_REASONING_OUTPUT_TOKENS,
  buildClassifierRequest, diagnoseAnthropicClassifierRejection, extractClassifierOutput,
  parseProviderEnvelope, preflightClassifierRequest,
};
