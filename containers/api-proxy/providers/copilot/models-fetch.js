'use strict';

const { getTargetScheme, stripTargetScheme } = require('../../proxy-utils');
const { isGithubCopilotCatalogTarget } = require('../copilot-auth');
const { buildCopilotModelsRequest, getCopilotValidationProbe } = require('../copilot-validation');
const { getByokModelsHeaders } = require('./auth-selection');

function createCopilotModelsMethods({ rawTarget, basePath, auth, oidcConfigured, authProvider, oidcProvider, resolveHeaders }) {
  const { githubToken, githubTokenAuthPrefix, integrationId, apiKey, staticAuthToken, databricksSelected } = auth;
  const modelsPath = (basePath && basePath !== '/') ? `${basePath}/models` : '/models';
  const modelsRequestContext = { rawTarget, githubTokenAuthPrefix, githubToken, integrationId };
  return {
    modelsPath,
    getValidationProbe() {
      return getCopilotValidationProbe({
        ...modelsRequestContext, oidcConfigured, authProvider, databricksSelected, authToken: staticAuthToken,
      });
    },
    getModelsFetchConfig() {
      if (databricksSelected) {
        if (!oidcConfigured || !oidcProvider?.isReady()) return null;
        return {
          url: `${getTargetScheme(rawTarget)}://${stripTargetScheme(rawTarget)}${modelsPath}`,
          opts: { method: 'GET', headers: resolveHeaders() },
          cacheKey: 'copilot',
          modelMetadataFormat: 'openai',
        };
      }
      if (oidcConfigured || !staticAuthToken) return null;

      if (isGithubCopilotCatalogTarget(rawTarget)) {
        if (!githubToken) return null;
        return buildCopilotModelsRequest(modelsRequestContext, { cacheKey: 'copilot' });
      }

      const headers = getByokModelsHeaders(apiKey);
      if (!headers) return null;
      return {
        url: `${getTargetScheme(rawTarget)}://${stripTargetScheme(rawTarget)}${modelsPath}`,
        opts: { method: 'GET', headers },
        cacheKey: 'copilot',
        modelMetadataFormat: 'openai',
      };
    },
  };
}

module.exports = { createCopilotModelsMethods };
