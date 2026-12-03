'use strict';

const { parseBodyAsObject } = require('../body-utils');
const { isValidHeaderName } = require('../oidc-adapter-utils');
const { buildUpstreamPath } = require('../proxy-utils');
const {
  CodexHostedWebPolicyError,
  makeCodexHostedWebTransform,
} = require('../codex-hosted-web');

/**
 * Header names that must never be overridden by caller-supplied extra headers.
 * These are the auth/proxy headers stripped or injected by the proxy itself.
 */
const PROTECTED_HEADER_NAMES = new Set([
  'authorization',
  'x-api-key',
  'x-goog-api-key',
  'proxy-authorization',
]);

/**
 * Parse a JSON object whose values must be strings.
 *
 * @param {string|undefined} raw
 * @param {string} invalidJsonMessage
 * @param {string} expectedObjectMessage
 * @param {(name: string) => string|null} validateName
 * @param {(name: string) => string} invalidValueMessage
 * @returns {Record<string, string>}
 */
function parseJsonStringMap(raw, invalidJsonMessage, expectedObjectMessage, validateName, invalidValueMessage) {
  if (!raw || !raw.trim()) return {};

  let parsed;
  try {
    parsed = JSON.parse(raw.trim());
  } catch {
    console.warn(invalidJsonMessage);
    return {};
  }

  if (typeof parsed !== 'object' || Array.isArray(parsed) || parsed === null) {
    console.warn(expectedObjectMessage);
    return {};
  }

  const result = {};
  for (const [name, value] of Object.entries(parsed)) {
    const invalidNameMessage = validateName(name);
    if (invalidNameMessage) {
      console.warn(invalidNameMessage);
      continue;
    }
    if (typeof value !== 'string') {
      console.warn(invalidValueMessage(name));
      continue;
    }
    result[name] = value;
  }

  return result;
}

/**
 * Parse the AWF_BYOK_EXTRA_HEADERS environment variable into a plain header map.
 *
 * The value must be a JSON object whose keys are valid HTTP header names and
 * whose values are strings.  Invalid entries are skipped with a console warning;
 * the function always returns a (possibly empty) object rather than throwing.
 *
 * Auth-critical header names (authorization, x-api-key, etc.) are rejected to
 * prevent accidental credential injection via this configuration path.
 *
 * @param {string|undefined} raw - Raw value of AWF_BYOK_EXTRA_HEADERS
 * @returns {Record<string, string>} Validated header map (may be empty)
 */
function parseByokExtraHeaders(raw) {
  return parseJsonStringMap(
    raw,
    'AWF_BYOK_EXTRA_HEADERS: invalid JSON; ignoring extra headers',
    'AWF_BYOK_EXTRA_HEADERS: expected a JSON object; ignoring extra headers',
    (name) => {
      const lowerName = name.toLowerCase();

      // Prevent prototype pollution / special keys in header maps.
      if (lowerName === '__proto__' || lowerName === 'constructor' || lowerName === 'prototype') {
        return `AWF_BYOK_EXTRA_HEADERS: "${name}" is not an allowed header name; skipping`;
      }

      if (PROTECTED_HEADER_NAMES.has(lowerName)) {
        return `AWF_BYOK_EXTRA_HEADERS: "${name}" is an auth-critical header and cannot be overridden; skipping`;
      }
      if (!isValidHeaderName(name)) {
        return `AWF_BYOK_EXTRA_HEADERS: "${name}" is not a valid HTTP header name; skipping`;
      }
      return null;
    },
    (name) => `AWF_BYOK_EXTRA_HEADERS: value for "${name}" must be a string; skipping`,
  );
}

/**
 * Parse AWF_BYOK_EXTRA_BODY_FIELDS into a plain string map.
 *
 * @param {string|undefined} raw - Raw value of AWF_BYOK_EXTRA_BODY_FIELDS
 * @returns {Record<string, string>} Validated body field map (may be empty)
 */
function parseByokExtraBodyFields(raw) {
  return parseJsonStringMap(
    raw,
    'AWF_BYOK_EXTRA_BODY_FIELDS: invalid JSON; ignoring extra body fields',
    'AWF_BYOK_EXTRA_BODY_FIELDS: expected a JSON object; ignoring extra body fields',
    (name) => {
      if (name === '__proto__' || name === 'constructor' || name === 'prototype') {
        return `AWF_BYOK_EXTRA_BODY_FIELDS: "${name}" is not an allowed field name; skipping`;
      }
      return null;
    },
    (name) => `AWF_BYOK_EXTRA_BODY_FIELDS: value for "${name}" must be a string; skipping`,
  );
}

/**
 * Inject non-overriding top-level JSON fields into a request body.
 *
 * @param {Buffer} body
 * @param {Record<string, string>} fields
 * @returns {Buffer|null}
 */
function injectByokExtraBodyFields(body, fields) {
  if (!fields || Object.keys(fields).length === 0) return null;

  const parsed = parseBodyAsObject(body);
  if (!parsed) return null;

  let changed = false;
  for (const [field, value] of Object.entries(fields)) {
    if (!Object.hasOwn(parsed, field)) {
      parsed[field] = value;
      changed = true;
    }
  }

  if (!changed) return null;
  return Buffer.from(JSON.stringify(parsed));
}

function resolveCopilotByokConfig(env, apiKey) {
  // Extra headers are only used for BYOK API key requests, not GitHub OAuth.
  const byokExtraHeaders = parseByokExtraHeaders(env.AWF_BYOK_EXTRA_HEADERS);
  const byokExtraBodyFields = parseByokExtraBodyFields(env.AWF_BYOK_EXTRA_BODY_FIELDS);
  const providerSessionId = (env.AWF_PROVIDER_SESSION_ID || '').trim() || undefined;
  // `session_id` (and `x-session-id`) are GitHub Copilot API conventions and
  // can be rejected by strict OpenAI-compatible servers (e.g. Azure OpenAI's
  // /openai/v1/responses returns HTTP 400 on unknown body params).  Auto-
  // injection is therefore strictly opt-in: AWF_PROVIDER_SESSION_ID is only
  // forwarded by the host wrapper when the caller sets
  // `apiProxy.targets.copilot.sessionId` (or `AWF_PROVIDER_SESSION_ID`)
  // explicitly — never derived from `GITHUB_RUN_ID`.
  if (providerSessionId) {
    const hasSessionIdHeader = Object.keys(byokExtraHeaders).some(k => k.toLowerCase() === 'x-session-id');
    if (!hasSessionIdHeader) {
      byokExtraHeaders['x-session-id'] = providerSessionId;
    }
    if (!Object.hasOwn(byokExtraBodyFields, 'session_id')) {
      byokExtraBodyFields.session_id = providerSessionId;
    }
  }

  const byokBodyFieldTransform = (apiKey && Object.keys(byokExtraBodyFields).length > 0)
    ? (body) => injectByokExtraBodyFields(body, byokExtraBodyFields)
    : null;
  return { byokExtraHeaders, byokBodyFieldTransform };
}

// An OpenAI-compatible API does not imply that a deployment enforces OpenAI's
// hosted-search filters. Only use those filters for the actual OpenAI API.
function makeCompatibleHostedWebTransform(policy, basePath, supportsOpenAIFilters = false) {
  const transform = makeCodexHostedWebTransform(supportsOpenAIFilters ? policy : { enabled: false });
  const enforce = (body, req) => {
    if (req) req.awfHostedWebAttemptTransform = enforce;
    if (!supportsOpenAIFilters) {
      const parsed = parseBodyAsObject(body);
      const models = [parsed?.model, ...(Array.isArray(parsed?.models) ? parsed.models : [])];
      const onlineModel = models.some(model => typeof model === 'string' && /:online$/i.test(model));
      const webPlugin = Array.isArray(parsed?.plugins)
        && parsed.plugins.some(plugin => plugin && typeof plugin === 'object' && plugin.id === 'web');
      const webFetch = Array.isArray(parsed?.tools) && parsed.tools.some(tool =>
        typeof tool?.type === 'string' && /^web_fetch(?:_|$)/.test(tool.type));
      if (onlineModel || webPlugin || webFetch) {
        throw new CodexHostedWebPolicyError(
          policy.enabled ? 'codex_hosted_web_policy_unsupported' : 'codex_hosted_web_disabled',
          'This provider-hosted retrieval surface cannot enforce the AWF domain policy.',
        );
      }
    }
    let transformReq = req;
    if (!req?.awfUpstreamPath) {
      transformReq = Object.create(req || null);
      try {
        transformReq.awfUpstreamPath = buildUpstreamPath(req?.url || '/', 'localhost', basePath);
      } catch {
        transformReq.awfUpstreamPath = req?.url || '/';
      }
    }
    try {
      return transform(body, transformReq);
    } catch (error) {
      if (!supportsOpenAIFilters && policy.enabled && error.code === 'codex_hosted_web_disabled') {
        throw new CodexHostedWebPolicyError(
          'codex_hosted_web_policy_unsupported',
          'This OpenAI-compatible provider cannot be assumed to enforce hosted-web domain filters.',
        );
      }
      throw error;
    }
  };
  return enforce;
}

// AWF injects this sentinel value into the *agent* environment for credential isolation.
// The ghu_ prefix is intentional: it matches the GitHub token shape that Copilot CLI
// auth pre-checks expect, but the 36 repeated 'a' characters make it unambiguous as
// a non-real placeholder.  It is defined in src/constants/placeholders.ts and must
// stay in sync.
const COPILOT_PLACEHOLDER_TOKEN = 'ghu_' + 'a'.repeat(36);

module.exports = {
  parseByokExtraHeaders,
  parseByokExtraBodyFields,
  injectByokExtraBodyFields,
  resolveCopilotByokConfig,
  makeCompatibleHostedWebTransform,
  COPILOT_PLACEHOLDER_TOKEN,
  // Exported for unit-test access only; not part of the public API.
  _testing: {
    parseByokExtraHeaders,
    parseByokExtraBodyFields,
    injectByokExtraBodyFields,
    COPILOT_PLACEHOLDER_TOKEN,
  },
};
