import { PROXY_ENV_VARS } from '../../upstream-proxy';
import { WrapperConfig } from '../../types';
import { addGithubTokenEnvVars } from './github-token-isolation';
import { COPILOT_BROKER_PRIVATE_ENV, COPILOT_BROKER_CONTEXT_ENV } from '../../copilot-token-broker';
import { trustedServiceSecretNames } from '../../trusted-service';
import { OIDC_AUTH_ENV_VARS, OPENAI_ENV, ANTHROPIC_ENV } from '../../api-proxy-env-constants';

export function buildExclusionSet(config: WrapperConfig): Set<string> {
  const excludedEnvVars = new Set([
    ...trustedServiceSecretNames(config),
    ...COPILOT_BROKER_PRIVATE_ENV,
    'PATH',
    'PWD',
    'OLDPWD',
    'SHLVL',
    '_',
    'SUDO_COMMAND',
    'SUDO_USER',
    'SUDO_UID',
    'SUDO_GID',
    'ACTIONS_RUNTIME_TOKEN',
    'ACTIONS_RESULTS_URL',
    'ACTIONS_ID_TOKEN_REQUEST_URL',
    'ACTIONS_ID_TOKEN_REQUEST_TOKEN',
    ...OIDC_AUTH_ENV_VARS,
    'AWF_AUTH_ANTHROPIC_TOKEN_URL',
    OPENAI_ENV.AUTH_HEADER,
    OPENAI_ENV.AUTH_SCHEME,
    ANTHROPIC_ENV.AUTH_HEADER,
    ANTHROPIC_ENV.AUTH_SCHEME,
    ...PROXY_ENV_VARS,
    'AWF_PREFLIGHT_BINARY',
    'AWF_ENSURE_USR_LOCAL_BIN',
    'AWF_STAGED_RUNNER_BINARY_NAME',
    'AWF_GEMINI_ENABLED',
    'AWF_AI_CREDITS_HARD_CAP',
    'AWF_TESTCONTAINERS_PROXY_IP',
    'MCP_GATEWAY_HOST_DOMAIN',
    'AWF_ENCLAVE_MCP_CAPABILITY',
    'AWF_ENCLAVE_MCP_GATEWAY_IDENTITY',
    'AWF_ENCLAVE_MCP_GATEWAY_ENDPOINT',
    'AWF_ENCLAVE_MCP_GATEWAY_CONTAINER',
    'AWF_ENCLAVE_MCP_READINESS_TIMEOUT_MS',
    'AWF_ENCLAVE_GITHUB_MCP_AGENT_ID',
    'AWF_ENCLAVE_GITHUB_EXECUTOR_CAPABILITY',
    'AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_CAPABILITY',
    'AWF_ENCLAVE_GITHUB_DELEGATION_CONTROL_ENDPOINT',
    'AWF_CONFIG',
    'AWF_ROUTING_CONFIG',
    'AWF_RESOLVED_CONFIG',
  ]);
  if (config.copilotTokenBroker) {
    for (const name of COPILOT_BROKER_CONTEXT_ENV) excludedEnvVars.add(name);
  }

  if (config.enableApiProxy) {
    excludedEnvVars.add('AGENT_API_KEY');
    excludedEnvVars.add('AWF_AGENT_API_KEY');
    excludedEnvVars.add('OPENAI_API_KEY');
    excludedEnvVars.add('OPENAI_KEY');
    excludedEnvVars.add('CODEX_API_KEY');
    excludedEnvVars.add('AWF_AUTH_OPENAI_IDENTITY_PROVIDER_ID');
    excludedEnvVars.add('AWF_AUTH_OPENAI_SERVICE_ACCOUNT_ID');
    excludedEnvVars.add('ANTHROPIC_API_KEY');
    excludedEnvVars.add('ANTHROPIC_AUTH_TOKEN');
    excludedEnvVars.add('CLAUDE_API_KEY');
    excludedEnvVars.add('COPILOT_GITHUB_TOKEN');
    excludedEnvVars.add('COPILOT_PROVIDER_API_KEY');
    excludedEnvVars.add('GEMINI_API_KEY');
    excludedEnvVars.add('GOOGLE_GEMINI_BASE_URL');
    excludedEnvVars.add('GEMINI_API_BASE_URL');
    excludedEnvVars.add('GOOGLE_API_KEY');
    excludedEnvVars.add('GOOGLE_VERTEX_BASE_URL');
    excludedEnvVars.add('FOUNDRY_API_KEY');
    excludedEnvVars.add('FOUNDRY_ENTRA_TOKEN');
    // GitHub tokens are excluded when API proxy is enabled (strict mode):
    // the agent must not hold live credentials that can be extracted via
    // /proc/self/environ or environment inspection.
    addGithubTokenEnvVars(excludedEnvVars);
    // Exclude the OpenAI endpoint override so the sidecar-isolated endpoint
    // URL is never visible to the untrusted agent via its environment.
    excludedEnvVars.add('OPENAI_ENDPOINT_OVERRIDE');
  }

  // A secret-backed OpenAI base URL supplied through
  // `apiProxy.targets.openai.baseUrlEnv` is resolved on the runner and passed to
  // the api-proxy sidecar only; the untrusted agent must never see the variable.
  if (config.openaiBaseUrlEnv?.trim()) {
    excludedEnvVars.add(config.openaiBaseUrlEnv.trim());
  }

  if (config.difcProxyHost) {
    // Redundant with enableApiProxy block above, kept for explicit documentation:
    // when DIFC proxy handles GitHub auth, tokens must never reach the agent.
    addGithubTokenEnvVars(excludedEnvVars);
  }

  if (config.enclaves?.enabled) {
    // Enclaves read private repositories on the primary agent's behalf. A
    // GitHub token in the primary environment would bypass mcpg and defeat
    // repository isolation, so strip tokens independently of proxy settings.
    addGithubTokenEnvVars(excludedEnvVars);
  }

  if (config.excludeEnv && config.excludeEnv.length > 0) {
    for (const name of config.excludeEnv) {
      excludedEnvVars.add(name);
    }
  }

  return excludedEnvVars;
}
