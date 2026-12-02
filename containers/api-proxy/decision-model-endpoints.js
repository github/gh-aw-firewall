'use strict';

const { lookupExactModelEndpoints } = require('./model-api-mapping');
const { getDecisionProtocol, getPricingEndpoint } = require('./proxy-utils');
const { getModelEligibilityScope } = require('./model-eligibility');
const { getReasoningScope } = require('./model-reasoning');
const { isGithubCopilotCatalogTarget } = require('./providers/copilot-auth');

function isFirstPartyDecisionScope(provider, scope) {
  const channel = provider === 'copilot' ? 'copilot-api' : 'native-api';
  return (provider === 'copilot' || provider === 'openai') &&
    scope?.deployment === undefined && (scope?.channel === undefined || scope.channel === channel);
}

function areDecisionOnlyEndpoints(endpoints) {
  return !!endpoints?.length && endpoints.every(getDecisionProtocol);
}

function isDecisionOnlyModel(id, provider, scope) {
  if (!isFirstPartyDecisionScope(provider, scope)) return false;
  return areDecisionOnlyEndpoints(lookupExactModelEndpoints(id?.toLowerCase(), provider)?.endpoints);
}

function buildDecisionEndpointError({ model, path, provider, req, targetHost, targetScheme = 'https' }) {
  if (!model || (provider !== 'copilot' && provider !== 'openai')) return null;
  if (provider === 'copilot' && !isGithubCopilotCatalogTarget(`${targetScheme}://${targetHost}`)) return null;
  const scope = provider === 'copilot'
    ? getModelEligibilityScope(provider, req)
    : getReasoningScope(provider, targetHost, targetScheme, req);
  if (!isFirstPartyDecisionScope(provider, scope)) return null;
  const id = model.toLowerCase();
  const protocol = getPricingEndpoint(path);
  const live = req.awfRuntimePricing?.[provider]?.find(record => record.id.toLowerCase() === id &&
    isFirstPartyDecisionScope(provider, record.scope))?.supportedEndpoints;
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
