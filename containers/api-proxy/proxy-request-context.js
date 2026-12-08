'use strict';

const { getCatalogueLoader } = require('./catalogue-loader');
const { captureRuntimePricing } = require('./runtime-model-catalog');
const { pinRequestEligibility } = require('./model-eligibility');
const { generateRequestId } = require('./logging');
const { isValidRequestId } = require('./request-headers');
const { isGithubCopilotCatalogTarget } = require('./providers/copilot-auth');
const { TRUSTED_SERVICE } = require('./trusted-service');
const { rememberInjectedCredentials } = require('./credential-protection');

function pinRequestContext(req, injectHeaders, provider, targetHost, targetScheme) {
  rememberInjectedCredentials(req, injectHeaders);
  req.awfTrustedService = injectHeaders[TRUSTED_SERVICE] === true;
  pinRequestEligibility(req);
  req.awfModelCatalogAuthoritative = provider === 'copilot' && isGithubCopilotCatalogTarget(targetHost);
  if (!Object.hasOwn(req, 'awfCatalogue')) req.awfCatalogue = getCatalogueLoader().capture();
  if (!req.awfRuntimePricing) req.awfRuntimePricing = captureRuntimePricing();
  req.awfFallbackTarget = Object.freeze({ targetHost, targetScheme });
  req.awfOriginProvider = provider;
  const clientRequestId = req.headers['x-request-id'];
  const requestId = req.awfRouting?.requestId
    || (isValidRequestId(clientRequestId) ? clientRequestId : generateRequestId());
  if (req.awfRouting) req.awfRouting.requestId = requestId;
  return requestId;
}

module.exports = { pinRequestContext };
