'use strict';

const { URL } = require('url');
const { composeBodyTransforms } = require('../../proxy-utils');
const { parseBodyAsObject } = require('../../body-utils');
const { sanitizeNullToolCallTypes } = require('../../body-transform');
const { parseCodexHostedWebPolicy } = require('../../codex-hosted-web');
const { makeCompatibleHostedWebTransform } = require('../copilot-byok');
const { isGithubCopilotCatalogTarget } = require('../copilot-auth');

function omitUnsupportedAutoModel(body, req, rawTarget) {
  if (!isGithubCopilotCatalogTarget(rawTarget)) return null;

  let pathname;
  try {
    pathname = new URL(req.url, 'http://localhost').pathname;
  } catch {
    return null;
  }
  if (pathname !== '/chat/completions' && pathname !== '/v1/chat/completions') return null;

  const parsed = parseBodyAsObject(body);
  if (!parsed || parsed.model !== 'auto') return null;

  delete parsed.model;
  return Buffer.from(JSON.stringify(parsed), 'utf8');
}

function createCopilotBodyTransforms(env, deps, rawTarget, basePath, byokBodyFieldTransform) {
  const isByok = !isGithubCopilotCatalogTarget(rawTarget);
  const hostedWebPolicy = isByok ? parseCodexHostedWebPolicy(env.AWF_CODEX_HOSTED_WEB_POLICY) : null;
  const supportsOpenAIFilters = rawTarget === 'api.openai.com' || rawTarget === 'https://api.openai.com';
  const hostedWebTransform = isByok
    ? makeCompatibleHostedWebTransform(hostedWebPolicy, basePath, supportsOpenAIFilters) : null;

  const sanitizedBodyTransform = composeBodyTransforms(
    deps.bodyTransform || null,
    (body) => { const result = sanitizeNullToolCallTypes(body); return result ? result.body : null; }
  );
  // Codex custom-tool translation returns { body, compatibility }, not Buffer | null.
  // It is applied separately in body-handler.js, which threads its metadata through retries.
  const baseBodyTransform = composeBodyTransforms(
    composeBodyTransforms(sanitizedBodyTransform, byokBodyFieldTransform),
    (body, req) => omitUnsupportedAutoModel(body, req, rawTarget)
  );
  return {
    bodyTransform: composeBodyTransforms(baseBodyTransform, hostedWebTransform),
    hostedWebPolicy,
    hostedWebTransform,
  };
}

module.exports = { createCopilotBodyTransforms };
