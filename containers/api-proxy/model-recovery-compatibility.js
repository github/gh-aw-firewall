'use strict';

const { normalizeModel } = require('./routing-catalogue');
const { resolveModelIdentity } = require('./model-identity');
const { getReasoningScope } = require('./model-reasoning');
const { getAutomaticModelEligibilityBlock } = require('./automatic-model-eligibility');
const { lookupExactModelProtocolToolCalls } = require('./model-api-mapping');
const { DEFAULT_CODING_TIERS, lookupTierInfo } = require('./routing-fallback-order');

const VERIFIED_NATIVE_CODING_TIERS = new Set(['standard', 'premium', 'lightweight']);
const NATIVE_CODING_ENDPOINT_SUPPORTS = Object.freeze({
  streaming: true,
  tool_calls: true,
  parallel_tool_calls: true,
});
const NATIVE_STREAMING_ONLY_SUPPORTS = Object.freeze({
  streaming: true,
});
// Exact API IDs with both controls in the pinned Codex catalogue:
// https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/models-manager/models.json
const NATIVE_OPENAI_RESPONSES_OUTPUT_CONTROL_MODELS = new Set([
  'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-astra',
  'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5',
]);

function nativeModel(model, provider) {
  return resolveModelIdentity(model, provider).wireId;
}

function protocolForUrl(url) {
  const path = new URL(url, 'http://localhost').pathname.replace(/\/+$/, '');
  if (/\/responses$/.test(path)) return 'responses';
  if (/\/chat\/completions$/.test(path)) return 'chat-completions';
  if (/\/messages$/.test(path)) return 'messages';
  return null;
}

function hasResponsesContinuation(parsed, req) {
  const metadata = parsed.client_metadata;
  return parsed.previous_response_id != null || parsed.conversation != null ||
    parsed.reasoning?.encrypted_content != null || metadata?.parent_response_id != null ||
    metadata?.['x-codex-turn-state'] != null || req.headers?.['x-codex-turn-state'] != null ||
    // The Responses API accepts item references with just an ID.
    (Array.isArray(parsed.input) && parsed.input.some(item =>
      typeof item?.id === 'string' && item.type == null && item.content == null));
}

// Automatic recovery is deliberately stricter than explicit fallback: unknown
// capabilities are not evidence that a replacement can preserve a feature.
function isRecoveryCompatible(record, provider, parsed, url, originalRecord, req = {}) {
  const protocol = protocolForUrl(url);
  if (!parsed || !protocol || getAutomaticModelEligibilityBlock(record) !== null) return false;
  if (typeof parsed.model === 'string' && parsed.model.includes('?')) return false;
  const scope = getReasoningScope(
    provider,
    req.awfFallbackTarget?.targetHost,
    req.awfFallbackTarget?.targetScheme,
    req,
  );
  const nativeOpenAIResponses = provider === 'openai' && protocol === 'responses' &&
    scope.channel === 'native-api' && scope.deployment === undefined;
  if (nativeOpenAIResponses && hasResponsesContinuation(parsed, req)) return false;
  const reasoningOptions = scope.deployment === undefined
    ? undefined
    : { scope: getReasoningScope(provider), maintained: false };
  const model = normalizeModel(record.id, record, provider, scope, undefined, reasoningOptions);
  if (!model.protocols?.includes(protocol)) return false;
  if (record.supportedEndpoints && !record.supportedEndpoints.some(endpoint =>
    typeof endpoint === 'string' && !endpoint.includes(':') &&
    protocolForUrl(`/${endpoint.replace(/^\/?(?:v1\/)?/, '').replace('chat_completions', 'chat/completions')}`) === protocol)) return false;
  // Native OpenAI and Anthropic /v1/models return ID-only records without
  // Copilot's capabilities.supports object. When a candidate has exact-ID
  // native protocol evidence (verified above) and a verified coding tier,
  // admit tool calling only when the exact reviewed protocol fact states
  // features.tool_calls.state === 'supported'; otherwise admit streaming-only.
  const isVerifiedNativeCodingModel = !record.capabilities?.supports &&
    (provider === 'openai' || provider === 'anthropic') &&
    scope.deployment === undefined &&
    VERIFIED_NATIVE_CODING_TIERS.has(lookupTierInfo(record.id, provider, DEFAULT_CODING_TIERS).tier);
  const nativeDefaultSupports = isVerifiedNativeCodingModel
    ? (lookupExactModelProtocolToolCalls(record.id, provider, protocol) === 'supported'
      ? NATIVE_CODING_ENDPOINT_SUPPORTS
      : NATIVE_STREAMING_ONLY_SUPPORTS)
    : {};
  const supports = record.capabilities?.supports || nativeDefaultSupports;
  const verifiedNativeOutputControls = nativeOpenAIResponses && isVerifiedNativeCodingModel &&
    NATIVE_OPENAI_RESPONSES_OUTPUT_CONTROL_MODELS.has(record.id);
  const effort = protocol === 'responses' ? parsed.reasoning?.effort
    : protocol === 'messages' ? parsed.output_config?.effort : parsed.reasoning_effort;
  if (effort !== undefined && !model.efforts?.includes(effort)) return false;
  const original = normalizeModel(
    originalRecord?.id || parsed.model, originalRecord, provider, scope, undefined, reasoningOptions,
  );
  if (original?.contextWindow && (!model.contextWindow || model.contextWindow < original.contextWindow)) return false;
  const outputLimit = record.capabilities?.limits?.max_output_tokens;
  const originalOutputLimit = originalRecord?.capabilities?.limits?.max_output_tokens;
  const requestedOutput = protocol === 'chat-completions'
    ? parsed.max_completion_tokens ?? parsed.max_tokens
    : parsed.max_tokens ?? parsed.max_completion_tokens ?? parsed.max_output_tokens;
  const requiredOutput = requestedOutput ??
    (Number.isFinite(originalOutputLimit) ? originalOutputLimit : undefined);
  if (requiredOutput !== undefined) {
    if (Number.isFinite(outputLimit)) {
      if (outputLimit < requiredOutput) return false;
    } else if (!isVerifiedNativeCodingModel || !Number.isFinite(model.contextWindow) || requiredOutput > model.contextWindow) {
      return false;
    }
  }

  const coreFields = new Set([
    'model', 'messages', 'input', 'instructions', 'system', 'max_tokens',
    'max_completion_tokens', 'max_output_tokens', 'stream', 'stream_options',
    'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning_effort', 'reasoning',
    'output_config', 'response_format', 'text',
  ]);
  for (const [field, value] of Object.entries(parsed)) {
    if (value === null || coreFields.has(field)) continue;
    if (nativeOpenAIResponses) {
      if (field === 'store' && value === false) continue;
      if (field === 'include') {
        // Requesting encrypted reasoning output does not replay prior reasoning.
        const supportsReasoning = model.efforts?.some(effort => effort !== 'none');
        if (!Array.isArray(value) || !value.every(feature =>
          feature === 'reasoning.encrypted_content' && supportsReasoning)) return false;
        continue;
      }
      if (field === 'prompt_cache_key' && typeof value === 'string') continue;
      if (field === 'client_metadata' && typeof value === 'object' && !Array.isArray(value) &&
          Object.values(value).every(item => typeof item === 'string')) continue;
    }
    if (supports[field] !== true) return false;
  }
  if (parsed.stream === true && supports.streaming !== true) return false;
  if (parsed.parallel_tool_calls === true && supports.parallel_tool_calls !== true) return false;
  if (parsed.stream_options && Object.keys(parsed.stream_options)
    .some(key => key !== 'include_usage' && supports[key] !== true)) return false;
  if (parsed.tool_choice && parsed.tool_choice !== 'none' && supports.tool_calls !== true) return false;
  if (parsed.response_format?.type && parsed.response_format.type !== 'text' &&
      supports.structured_outputs !== true) return false;
  if (parsed.text?.format?.type && parsed.text.format.type !== 'text' &&
      supports.structured_outputs !== true) return false;
  if (parsed.text && Object.entries(parsed.text).some(([key, value]) =>
    key !== 'format' && supports[key] !== true &&
    !(verifiedNativeOutputControls && key === 'verbosity' && ['low', 'medium', 'high'].includes(value)))) return false;
  if (parsed.reasoning && Object.entries(parsed.reasoning).some(([key, value]) =>
    key !== 'effort' && supports[key] !== true &&
    !(verifiedNativeOutputControls && key === 'summary' && value === 'auto'))) return false;
  if (parsed.output_config && Object.keys(parsed.output_config).some(key => key !== 'effort' && supports[key] !== true)) return false;

  if (Array.isArray(parsed.tools)) {
    for (const tool of parsed.tools) {
      const type = tool?.type || (tool?.name ? 'function' : null);
      if (type !== 'function' && type !== 'custom') return false;
      if (supports.tool_calls !== true) return false;
      if ((tool.strict === true || tool.function?.strict === true) && supports.structured_outputs !== true) return false;
      if (type === 'custom' && !(provider === 'copilot' && protocol === 'responses') &&
          supports.custom_tools !== true) return false;
    }
  }
  const pendingContent = [parsed.messages, parsed.input, parsed.system];
  while (pendingContent.length > 0) {
    const value = pendingContent.pop();
    if (!value || typeof value !== 'object') continue;
    // Disabling storage does not make model-bound input replayable.
    if (nativeOpenAIResponses && (value.encrypted_content != null || value.encrypted_function_args != null ||
        ['item_reference', 'reasoning', 'compaction', 'context_compaction'].includes(value.type))) return false;
    if ((value.tool_calls || value.tool_call_id || value.type === 'tool_use' ||
        value.type === 'tool_result' || value.type === 'function_call' ||
        value.type === 'function_call_output') && supports.tool_calls !== true) return false;
    if (['image', 'image_url', 'input_image'].includes(value.type) && supports.vision !== true) return false;
    if (['input_audio', 'audio', 'video', 'file', 'input_file'].includes(value.type) &&
        supports[value.type] !== true) return false;
    if (value.type && ![
      'text', 'input_text', 'output_text', 'message', 'refusal', 'function',
      'tool_use', 'tool_result', 'function_call', 'function_call_output',
      'image', 'image_url', 'input_image', 'input_audio', 'audio', 'video',
      'file', 'input_file',
    ].includes(value.type) && supports[value.type] !== true) return false;
    for (const [key, child] of Object.entries(value)) {
      if ((value.type === 'tool_use' && key === 'input') ||
          (['image', 'image_url', 'input_image'].includes(value.type) && key === 'source')) continue;
      if (child && typeof child === 'object') pendingContent.push(child);
    }
  }
  return true;
}

module.exports = { isRecoveryCompatible, nativeModel, protocolForUrl };
