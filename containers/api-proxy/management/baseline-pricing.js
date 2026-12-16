'use strict';

const { isModelPermittedByPolicy } = require('../guards/model-policy-guard');
const { isInferenceRequest } = require('../upstream-log');
const { logRequest } = require('../logging');
const { ManagementRequestError, readBoundedJsonBody, writeRequestError, writeJson } = require('./select-model-handler');

// All provider listeners share one startup window, not one per connection.
function createBaselinePricing({ getRoutingState, getCachedModels, modelPolicy }) {
  let baseline;
  let started = false;

  async function handle(req, res) {
    try {
      const body = await readBoundedJsonBody(req, 1024, 5000);
      const { provider, model } = body ?? {};
      if (!['copilot', 'openai', 'anthropic'].includes(provider) ||
          typeof model !== 'string' || !/^[a-zA-Z0-9_.:-]{1,200}$/.test(model) ||
          /^(?:auto|router|unknown)$/i.test(model) || Object.keys(body).length !== 2) {
        throw new ManagementRequestError(400, 'invalid_request_error', 'Expected a provider and concrete model ID');
      }
      // Check after reading the body: inference may have started in the meantime.
      if (started || (baseline && (provider !== baseline.provider || model !== baseline.model))) {
        throw new ManagementRequestError(409, 'baseline_locked', 'Baseline pricing is locked');
      }
      const models = getCachedModels()[provider];
      if (getRoutingState?.()?.selection?.provider !== provider ||
          !Array.isArray(models) || !models.includes(model) ||
          !isModelPermittedByPolicy(model, modelPolicy?.allowedModels, modelPolicy?.disallowedModels, provider)) {
        throw new ManagementRequestError(400, 'invalid_request_error', 'Baseline model unavailable');
      }
      if (res.destroyed || res.writableEnded) return;
      baseline = Object.freeze({ provider, model });
      res.writeHead(204);
      res.end();
    } catch (error) {
      if (error instanceof ManagementRequestError) return writeRequestError(req, res, error);
      logRequest('error', 'baseline_registration_failed', { reason: 'unexpected_error' });
      writeJson(res, 500, { error: { type: 'baseline_registration_failed', message: 'Baseline unavailable' } });
    }
  }

  function capture(req, upgrade = false) {
    if (req.awfRequestContext?.purpose === 'routing_classification') return;
    if (!upgrade && (req.method !== 'POST' ||
        (!isInferenceRequest(req.method, req.url) && !/^\/messages\/*(?:\?|$)/.test(req.url)))) return;
    started = true;
    if (baseline) req.awfBaseline = baseline;
  }

  return { handle, capture };
}

module.exports = { createBaselinePricing };
