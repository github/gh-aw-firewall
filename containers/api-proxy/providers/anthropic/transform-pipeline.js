'use strict';

const { composeBodyTransforms } = require('../../proxy-utils');
const {
  parseClaudeHostedWebPolicy,
  makeClaudeHostedWebTransform,
} = require('../../claude-hosted-web');

let makeAnthropicTransform, loadCustomTransform, EXTENDED_CACHE_BETA;
try {
  ({ makeAnthropicTransform, loadCustomTransform, EXTENDED_CACHE_BETA } = require('../../anthropic-transforms'));
} catch (err) {
  if (err && err.code === 'MODULE_NOT_FOUND') {
    makeAnthropicTransform = () => () => null;
    loadCustomTransform = () => null;
    EXTENDED_CACHE_BETA = undefined;
  } else {
    throw err;
  }
}

function createAnthropicTransformPipeline(env, {
  autoCache,
  cacheTailTtl,
  dropTools,
  stripAnsi,
  transformFile,
}) {
  const customTransform = loadCustomTransform(transformFile);
  const optimisationsTransform = makeAnthropicTransform({
    autoCache,
    tailTtl: cacheTailTtl,
    dropTools,
    stripAnsiCodes: stripAnsi,
    customTransform,
  });

  // Parse at construction time so an invalid internal policy fails startup.
  const hostedWebPolicy = parseClaudeHostedWebPolicy(env.AWF_CLAUDE_HOSTED_WEB_POLICY);
  const hostedWebTransform = makeClaudeHostedWebTransform(hostedWebPolicy);

  return {
    customTransform,
    optimisationsTransform,
    hostedWebPolicy,
    extendedCacheBeta: EXTENDED_CACHE_BETA,
    // The hosted-web policy runs last so no earlier transform (prompt-cache,
    // tool-drop, or custom transform) can re-expand or remove the domain policy.
    compose: (bodyTransform) => composeBodyTransforms(
      composeBodyTransforms(bodyTransform, optimisationsTransform),
      hostedWebTransform,
    ),
  };
}

module.exports = { createAnthropicTransformPipeline };
