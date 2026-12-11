import { WrapperConfig, API_PROXY_PORTS } from '../../types';
import { getConfigEnvValue, getLowerCaseProcessEnvValue } from '../../env-utils';
import { ANTHROPIC_ENV, COPILOT_ENV, GEMINI_ENV, OPENAI_ENV, VERTEX_ENV } from '../../api-proxy-env-constants';
import { buildProviderTargetEnv } from '../api-proxy-target-env';
import { buildProviderCredentialIsolationEnv, isDatabricksAdapterConfigured } from './provider-credential-isolation';

interface AnthropicCredentialEnvParams {
  config: WrapperConfig;
  proxyIp: string;
}

export function isAnthropicAzureOidcConfigured(config: WrapperConfig): boolean {
  const resolveAuthValue = (configValue: unknown, envVar: string, hostValue?: string): string | undefined => {
    if (typeof configValue === 'string' && configValue.trim()) return configValue.trim();
    return getConfigEnvValue(config, envVar)?.trim() || hostValue?.trim() || undefined;
  };
  const authType = resolveAuthValue(config.authType, 'AWF_AUTH_TYPE', process.env.AWF_AUTH_TYPE)?.toLowerCase();
  const authProvider = resolveAuthValue(config.authProvider, 'AWF_AUTH_PROVIDER', process.env.AWF_AUTH_PROVIDER)
    ?.toLowerCase() || 'azure';
  if (authType !== 'github-oidc' || authProvider !== 'azure'
    || !resolveAuthValue(config.authAzureTenantId, 'AWF_AUTH_AZURE_TENANT_ID', process.env.AWF_AUTH_AZURE_TENANT_ID)
    || !resolveAuthValue(config.authAzureClientId, 'AWF_AUTH_AZURE_CLIENT_ID', process.env.AWF_AUTH_AZURE_CLIENT_ID)) {
    return false;
  }

  const targets = buildProviderTargetEnv(config);
  const anthropicTarget = targets[ANTHROPIC_ENV.TARGET];
  const targetOrigin = (value: string | undefined): string | undefined => {
    if (!value?.trim()) return undefined;
    try {
      const input = value.trim();
      const url = new URL(/^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(input) ? input : `https://${input}`);
      if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) return undefined;
      return url.origin;
    } catch {
      return undefined;
    }
  };
  const origin = targetOrigin(anthropicTarget);
  if (!origin || !anthropicTarget) return false;

  const hostname = new URL(origin).hostname.toLowerCase().replace(/\.$/, '');
  if (['api.openai.com', 'api.anthropic.com', 'githubcopilot.com'].includes(hostname)
    || hostname.endsWith('.githubcopilot.com')
    || (hostname.startsWith('copilot-api.') && hostname.endsWith('.ghe.com'))) {
    return false;
  }

  const byokTarget = targets[COPILOT_ENV.PROVIDER_BASE_URL];
  if (byokTarget?.trim()) return origin === targetOrigin(byokTarget);

  const explicitTargets = [
    targets[OPENAI_ENV.TARGET],
    anthropicTarget,
    targets[COPILOT_ENV.API_TARGET],
    targets[GEMINI_ENV.TARGET],
    targets[VERTEX_ENV.TARGET],
  ].filter((target): target is string => !!target?.trim());
  const origins = explicitTargets.map(targetOrigin);
  return origins.every(target => !!target && target === origins[0]) && origin === origins[0];
}

function shouldProxyAnthropic(config: WrapperConfig): boolean {
  const normalizedAuthType = getLowerCaseProcessEnvValue('AWF_AUTH_TYPE') || '';
  const normalizedAuthProvider = getLowerCaseProcessEnvValue('AWF_AUTH_PROVIDER') || '';
  return Boolean(config.anthropicApiKey || (normalizedAuthType === 'github-oidc' && normalizedAuthProvider === 'anthropic') ||
    isAnthropicAzureOidcConfigured(config) || isDatabricksAdapterConfigured(config, 'anthropic'));
}

export function buildAnthropicCredentialEnv(params: AnthropicCredentialEnvParams): Record<string, string> {
  const { config, proxyIp } = params;
  // Set placeholder credentials for Claude Code CLI credential isolation.
  // Real authentication happens via ANTHROPIC_BASE_URL pointing to api-proxy.
  // Use sk-ant- prefix so Claude Code's key-format validation passes.
  //
  // NOTE: ANTHROPIC_API_KEY is NOT set here — it is excluded from the agent env
  // via excluded-vars.ts when enableApiProxy is active. Setting it (even as a
  // placeholder) would cause Claude Code to attempt direct auth with it instead
  // of routing through ANTHROPIC_BASE_URL.
  return buildProviderCredentialIsolationEnv({
    providerName: 'Anthropic',
    proxyIp,
    port: API_PROXY_PORTS.ANTHROPIC,
    enabled: shouldProxyAnthropic(config),
    baseUrlVarNames: ['ANTHROPIC_BASE_URL'],
    target: config.anthropicApiTarget,
    basePath: config.anthropicApiBasePath,
    placeholders: {
      ANTHROPIC_AUTH_TOKEN: 'sk-ant-placeholder-key-for-credential-isolation',
    },
    // Set API key helper for Claude Code CLI to use credential isolation.
    // The helper script returns a placeholder key; real authentication happens via ANTHROPIC_BASE_URL.
    extraEnv: {
      CLAUDE_CODE_API_KEY_HELPER: '/usr/local/bin/get-claude-key.sh',
    },
  });
}
