'use strict';

const { isNativeMaintainedEndpointScope, lookupExactModelEndpoints } = require('./model-api-mapping');
const { splitModelParameters } = require('./model-parameters');
const { getDecisionProtocol, getPricingEndpoint } = require('./proxy-utils');
const { getReasoningScope } = require('./model-reasoning');

function isFirstPartyDecisionScope(provider, scope) {
  return (provider === 'copilot' || provider === 'openai') &&
    isNativeMaintainedEndpointScope(provider, scope);
}

function areDecisionOnlyEndpoints(endpoints) {
  return !!endpoints?.length && endpoints.every(getDecisionProtocol);
}

function getLiveEndpoints(runtimeCatalog, provider, id) {
  return runtimeCatalog?.[provider]?.find(record => record.id.toLowerCase() === id &&
    isFirstPartyDecisionScope(provider, record.scope))?.supportedEndpoints;
}

function isDecisionOnlyModel(id, provider, scope, runtimeCatalog) {
  if (!isFirstPartyDecisionScope(provider, scope)) return false;
  const key = id?.toLowerCase();
  return areDecisionOnlyEndpoints(lookupExactModelEndpoints(key, provider)?.endpoints) ||
    areDecisionOnlyEndpoints(getLiveEndpoints(runtimeCatalog, provider, key));
}

function buildDecisionEndpointError({ model, path, provider, req, targetHost, targetScheme = 'https' }) {
  if (typeof model !== 'string' || !model.trim() || (provider !== 'copilot' && provider !== 'openai')) return null;
  const scope = getReasoningScope(provider, targetHost, targetScheme, req);
  if (!isFirstPartyDecisionScope(provider, scope)) return null;
  const { baseModel } = splitModelParameters(model);
  const id = baseModel.trim().toLowerCase();
  if (!id) return null;
  const protocol = getPricingEndpoint(path);
  const live = getLiveEndpoints(req.awfRuntimePricing, provider, id);
  if (protocol) {
    const endpoints = Array.isArray(live) ? live : lookupExactModelEndpoints(id, provider)?.endpoints;
    if (endpoints?.some(endpoint => getDecisionProtocol(endpoint) === protocol)) return null;
  } else if (!areDecisionOnlyEndpoints(live) && !isDecisionOnlyModel(id, provider, scope)) {
    return null;
  }
  return {
    code: 'unsupported_endpoint_for_model',
    type: 'invalid_request_error',
    message: 'The dispatched model does not support this inference endpoint.',
  };
}

module.exports = { buildDecisionEndpointError, isDecisionOnlyModel };
