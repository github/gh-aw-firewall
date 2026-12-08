'use strict';

const CLOUD_OIDC_PROVIDER_FACTORIES = {
  databricks: {
    createConfig(env) {
      return {
        host: env.AWF_AUTH_DATABRICKS_HOST,
        clientId: env.AWF_AUTH_DATABRICKS_CLIENT_ID,
        oidcAudience: env.AWF_AUTH_OIDC_AUDIENCE,
        requestUrl: env.ACTIONS_ID_TOKEN_REQUEST_URL,
        requestToken: env.ACTIONS_ID_TOKEN_REQUEST_TOKEN,
      };
    },
    create(config) {
      const { DatabricksOidcTokenProvider } = require('../databricks-oidc-token-provider');
      return new DatabricksOidcTokenProvider(config);
    },
  },
  aws: {
    create(env, { requestUrl, requestToken }) {
      const roleArn = env.AWF_AUTH_AWS_ROLE_ARN;
      const region = env.AWF_AUTH_AWS_REGION;
      if (!roleArn || !region) return null;
      const { AwsOidcTokenProvider } = require('../aws-oidc-token-provider');
      return {
        awsOidcProvider: new AwsOidcTokenProvider({
          requestUrl,
          requestToken,
          roleArn,
          region,
          roleSessionName: env.AWF_AUTH_AWS_ROLE_SESSION_NAME,
          oidcAudience: env.AWF_AUTH_OIDC_AUDIENCE,
        }),
      };
    },
  },
  gcp: {
    create(env, { requestUrl, requestToken }) {
      const workloadIdentityProvider = env.AWF_AUTH_GCP_WORKLOAD_IDENTITY_PROVIDER;
      if (!workloadIdentityProvider) return null;
      const { GcpOidcTokenProvider } = require('../gcp-oidc-token-provider');
      return {
        oidcProvider: new GcpOidcTokenProvider({
          requestUrl,
          requestToken,
          workloadIdentityProvider,
          serviceAccount: env.AWF_AUTH_GCP_SERVICE_ACCOUNT,
          oidcAudience: env.AWF_AUTH_OIDC_AUDIENCE,
          scope: env.AWF_AUTH_GCP_SCOPE,
        }),
      };
    },
  },
  openai: {
    create(env, { requestUrl, requestToken, allowOpenAiWif }) {
      if (!allowOpenAiWif) return null;
      const identityProviderId = env.AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID;
      const serviceAccountId = env.AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID;
      if (!identityProviderId || !serviceAccountId) return null;
      const { OpenAIOidcTokenProvider } = require('../openai-oidc-token-provider');
      return {
        oidcProvider: new OpenAIOidcTokenProvider({
          requestUrl,
          requestToken,
          identityProviderId,
          serviceAccountId,
          oidcAudience: env.AWF_AUTH_OIDC_AUDIENCE,
        }),
      };
    },
  },
  azure: {
    create(env, { requestUrl, requestToken }) {
      const tenantId = env.AWF_AUTH_AZURE_TENANT_ID;
      const clientId = env.AWF_AUTH_AZURE_CLIENT_ID;
      if (!tenantId || !clientId) return null;
      const { OidcTokenProvider } = require('../oidc-token-provider');
      return {
        oidcProvider: new OidcTokenProvider({
          requestUrl,
          requestToken,
          tenantId,
          clientId,
          oidcAudience: env.AWF_AUTH_OIDC_AUDIENCE || 'api://AzureADTokenExchange',
          azureScope: env.AWF_AUTH_AZURE_SCOPE || 'https://cognitiveservices.azure.com/.default',
          azureCloud: env.AWF_AUTH_AZURE_CLOUD,
        }),
      };
    },
  },
};

function createDatabricksOidcProvider(env) {
  const factory = CLOUD_OIDC_PROVIDER_FACTORIES.databricks;
  const config = factory.createConfig(env);
  return { config, provider: factory.create(config) };
}

function createCloudOidcProvider(authProvider, env, { allowOpenAiWif = false } = {}) {
  const factory = Object.hasOwn(CLOUD_OIDC_PROVIDER_FACTORIES, authProvider)
    ? CLOUD_OIDC_PROVIDER_FACTORIES[authProvider]
    : null;
  if (!factory || authProvider === 'databricks') return null;
  const requestUrl = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) return null;
  return factory.create(env, { requestUrl, requestToken, allowOpenAiWif });
}

module.exports = {
  createDatabricksOidcProvider,
  createCloudOidcProvider,
};
