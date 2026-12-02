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
const FUNCTION_FIELDS = new Set(['type', 'name', 'description', 'parameters', 'function', 'strict']);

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
    if (typeof tool.type === 'string') {
      if (tool.type === 'function' && Object.keys(tool).every(field => FUNCTION_FIELDS.has(field))) continue;
      if (['code_execution', 'computer_use'].includes(tool.type) && Object.keys(tool).length === 1) continue;
      throw new GeminiHostedWebPolicyError(
        policy.enabled ? 'gemini_hosted_web_tool_unrecognized' : 'gemini_hosted_web_disabled',
        'Gemini Interactions retrieval has no supported provider-enforced domain filter.',
        policy.enabled ? 400 : 403,
      );
    }
    for (const field of Object.keys(tool)) {
      if (LOCAL_TOOL_FIELDS.has(field)) continue;
      if (!policy.enabled) {
        throw new GeminiHostedWebPolicyError(
          'gemini_hosted_web_disabled',
          'Gemini hosted retrieval tools are disabled by AWF policy.',
        );
      }
      if (!RETRIEVAL_FIELDS.has(field)) {
        throw new GeminiHostedWebPolicyError(
          'gemini_hosted_web_tool_unrecognized',
          'Unrecognized Gemini retrieval tool; AWF cannot prove the domain policy applies.',
          400,
        );
      }
      throw new GeminiHostedWebPolicyError(
        'gemini_hosted_web_policy_unsupported',
        'This Gemini retrieval tool has no supported provider-enforced domain filter.',
      );
    }
  }
  return null;
}

function makeGeminiHostedWebTransform(policy) {
  policy = policy || { enabled: false };
  return (bodyBuffer, req) => {
    const pathname = decodeURIComponent(new URL(req?.url || '/', 'http://localhost').pathname).replace(/\/+$/, '');
    if (pathname.endsWith(':batchGenerateContent')) {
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
