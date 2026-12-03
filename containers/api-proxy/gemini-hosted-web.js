'use strict';

const { parseHostedWebPolicy } = require('./hosted-web-policy');

const LOCAL_TOOL_FIELDS = new Set([
  'functionDeclarations', 'function_declarations',
  'codeExecution', 'code_execution',
  'computerUse', 'computer_use',
]);
const RETRIEVAL_FIELDS = new Set([
  'urlContext', 'url_context',
  'googleSearch', 'google_search',
  'googleSearchRetrieval', 'google_search_retrieval',
  'retrieval', 'enterpriseWebSearch', 'enterprise_web_search',
  'googleMaps', 'google_maps', 'fileSearch', 'file_search',
]);
const FUNCTION_FIELDS = new Set([
  'type', 'name', 'description', 'parameters', 'function', 'strict',
  'defer_loading', 'short_description', 'deferLoading', 'shortDescription',
]);
const COMPUTER_USE_FIELDS = new Set([
  'type', 'environment', 'excluded_predefined_functions', 'excludedPredefinedFunctions',
  'enable_prompt_injection_detection', 'enablePromptInjectionDetection',
  'disabled_safety_policies', 'disabledSafetyPolicies',
]);

class GeminiHostedWebPolicyError extends Error {
  constructor(code, message, statusCode = 403) {
    super(message);
    this.name = 'GeminiHostedWebPolicyError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function parseGeminiHostedWebPolicy(raw) {
  return parseHostedWebPolicy(raw, 'AWF_GEMINI_HOSTED_WEB_POLICY');
}

function applyGeminiHostedWebPolicy(body, policy) {
  // Agent-backed Interactions can enable retrieval without declaring tools.
  if (body && Object.prototype.hasOwnProperty.call(body, 'agent')) {
    throw new GeminiHostedWebPolicyError(
      policy.enabled ? 'gemini_hosted_web_policy_unsupported' : 'gemini_hosted_web_disabled',
      'Gemini agent-backed retrieval has no supported provider-enforced domain filter.',
    );
  }
  if (body && ('cachedContent' in Object(body) || 'cached_content' in Object(body))) {
    throw new GeminiHostedWebPolicyError(
      'gemini_hosted_web_policy_unsupported',
      'Gemini cached content cannot be inspected for hosted retrieval tools.',
    );
  }
  if (!body || !Array.isArray(body.tools)) return null;
  for (const tool of body.tools) {
    if (!tool || typeof tool !== 'object' || Array.isArray(tool)) {
      throw new GeminiHostedWebPolicyError(
        'gemini_hosted_web_tool_unrecognized',
        'Unrecognized Gemini tool shape.',
        400,
      );
    }
    const fields = Object.keys(tool);
    const recognizedRetrieval = RETRIEVAL_FIELDS.has(tool.type) || fields.some(field => RETRIEVAL_FIELDS.has(field));
    if (recognizedRetrieval) {
      throw new GeminiHostedWebPolicyError(
        policy.enabled ? 'gemini_hosted_web_policy_unsupported' : 'gemini_hosted_web_disabled',
        policy.enabled
          ? 'This Gemini retrieval tool has no supported provider-enforced domain filter.'
          : 'Gemini hosted retrieval tools are disabled by AWF policy.',
      );
    }
    const localFields = tool.type === 'function' ? FUNCTION_FIELDS
      : tool.type === 'computer_use' ? COMPUTER_USE_FIELDS
        : tool.type === 'code_execution' ? new Set(['type']) : null;
    if (localFields ? fields.every(field => localFields.has(field))
      : !('type' in tool) && fields.every(field => LOCAL_TOOL_FIELDS.has(field))) continue;
    throw new GeminiHostedWebPolicyError(
      policy.enabled ? 'gemini_hosted_web_tool_unrecognized' : 'gemini_hosted_web_disabled',
      'Unrecognized Gemini tool; AWF cannot prove the domain policy applies.',
      policy.enabled ? 400 : 403,
    );
  }
  return null;
}

function makeGeminiHostedWebTransform(policy) {
  policy = policy || { enabled: false };
  return (bodyBuffer, req) => {
    const pathname = decodeURIComponent(new URL(req?.awfUpstreamPath || req?.url || '/', 'http://localhost').pathname).replace(/\/+$/, '');
    const vertexBatchCreate = /\/v1(?:beta1)?\/projects\/[^/]+\/locations\/[^/]+\/batchPredictionJobs$/.test(pathname)
      && (!req?.method || req.method.toUpperCase() === 'POST');
    if (pathname.endsWith(':batchGenerateContent') || vertexBatchCreate) {
      throw new GeminiHostedWebPolicyError(
        'gemini_hosted_web_policy_unsupported',
        'Gemini batch submissions cannot be inspected for hosted retrieval tools.',
      );
    }
    let body;
    try {
      body = JSON.parse(bodyBuffer.toString('utf8'));
    } catch {
      return null;
    }
    return applyGeminiHostedWebPolicy(body, policy);
  };
}

module.exports = {
  GeminiHostedWebPolicyError,
  parseGeminiHostedWebPolicy,
  applyGeminiHostedWebPolicy,
  makeGeminiHostedWebTransform,
};
