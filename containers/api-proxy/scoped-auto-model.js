'use strict';

const { parseBodyAsObject } = require('./body-utils');
const { stripRedundantProviderPrefix } = require('./model-utils');
const { splitModelParameters } = require('./model-parameters');
const { selectProxyAutoCandidates, rewriteProxyAutoBody } = require('./tier-model-selector');

const MODEL_PROVIDERS = Object.freeze({
  anthropic: /^claude[-.]/i,
  openai: /^(?:gpt[-.]|o[1-9](?:[-.]|$))/i,
  google: /^gemini[-.]/i,
});
const ENDPOINTS = Object.freeze(['messages', 'chat/completions', 'responses']);
const ENDPOINT_TO_CANONICAL = Object.freeze({
  messages: '/v1/messages',
  'chat/completions': '/chat/completions',
  responses: '/responses',
});

function normalizeEndpoint(endpoint) {
  if (typeof endpoint !== 'string') return null;
  const normalized = endpoint.replace(/^\/(?:v1\/)?/, '').replace(/\/+$/, '');
  return normalized === 'chat_completions' ? 'chat/completions' : normalized;
}

function pickerError(message, code, statusCode = 400) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  error.type = statusCode === 503 ? 'service_unavailable' : 'invalid_request_error';
  return error;
}

function parseScopedAutoRequest(body, req, provider) {
  const parsed = parseBodyAsObject(body);
  if (!parsed || !Object.hasOwn(parsed, 'model_provider')) return null;
  const model = stripRedundantProviderPrefix(parsed.model, provider);
  const { baseModel, parameterSuffix } = splitModelParameters(model);
  const modelProvider = parsed.model_provider;
  if (
    typeof baseModel !== 'string' || baseModel.toLowerCase() !== 'auto' ||
    typeof modelProvider !== 'string' || !Object.hasOwn(MODEL_PROVIDERS, modelProvider)
  ) {
    throw pickerError(
      'model_provider requires model "auto" (optionally with a query suffix) and one of: anthropic, openai, google. It constrains the model family, not the inference backend.',
      'invalid_scoped_auto_request',
    );
  }
  let endpoint;
  try {
    endpoint = normalizeEndpoint(new URL(req?.url, 'http://localhost').pathname);
  } catch {
    endpoint = null;
  }
  if (req?.method !== 'POST' || !ENDPOINTS.includes(endpoint)) {
    throw pickerError(
      'Provider-scoped auto is supported on POST /messages, /chat/completions, and /responses (also with /v1 prefixes).',
      'unsupported_scoped_auto_endpoint',
    );
  }
  return {
    parsed,
    modelProvider,
    endpoint,
    parameterSuffix,
  };
}

function filterModelsByFamily(models, modelProvider) {
  const family = MODEL_PROVIDERS[modelProvider];
  if (!family) return [];
  return (models || []).filter(model => typeof model === 'string' && family.test(model));
}

function getScopedAutoCandidates(provider, modelProvider, endpoint, models, records, policy, options = {}) {
  const canonicalEndpoint = ENDPOINT_TO_CANONICAL[endpoint];
  if (!canonicalEndpoint) return [];
  return selectProxyAutoCandidates({
    provider,
    canonicalEndpoint,
    models: filterModelsByFamily(models, modelProvider),
    records,
    policy,
    effortOverride: options.effortOverride ?? null,
    options,
  }).map(entry => entry.wireModel);
}

function rewriteScopedAutoRequest(selection, provider, models, records, policy, options = {}) {
  const canonicalEndpoint = ENDPOINT_TO_CANONICAL[selection.endpoint];
  if (!canonicalEndpoint) return null;
  return rewriteProxyAutoBody({
    parsed: selection.parsed,
    originalModel: selection.parsed.model,
    parameterSuffix: selection.parameterSuffix,
    provider,
    endpoint: selection.endpoint,
    canonicalEndpoint,
    models: filterModelsByFamily(models, selection.modelProvider),
    records,
    policy,
    options,
    logPrefix: `[model-resolver] scoped auto (${selection.modelProvider}, ${selection.endpoint})`,
    stripFields: ['model_provider'],
  });
}

function reflectScopedAuto(provider, models, records, policy, options = {}) {
  return {
    model: 'auto',
    constraint_field: 'model_provider',
    model_providers: Object.keys(MODEL_PROVIDERS),
    preserves_backend: true,
    requires_advertised_endpoints: true,
    candidates: Object.fromEntries(Object.keys(MODEL_PROVIDERS).map(modelProvider => [
      modelProvider,
      Object.fromEntries(ENDPOINTS.map(endpoint => [
        endpoint, getScopedAutoCandidates(provider, modelProvider, endpoint, models, records, policy, options),
      ])),
    ])),
  };
}

module.exports = { parseScopedAutoRequest, rewriteScopedAutoRequest, reflectScopedAuto, pickerError };
