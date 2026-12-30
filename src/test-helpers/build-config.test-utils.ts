import { buildConfig } from '../commands/build-config';

type BuildConfigInputs = Parameters<typeof buildConfig>[0];

/** Minimal valid inputs for buildConfig */
export function buildMinimalBuildConfigInput(
  overrides: Partial<BuildConfigInputs> = {},
): BuildConfigInputs {
  return {
    options: {
      keepContainers: false,
      tty: false,
      workDir: '/tmp/awf-test',
      buildLocal: false,
      skipPull: false,
      imageRegistry: 'ghcr.io/github/gh-aw-firewall',
      imageTag: 'latest',
      envAll: false,
      enableHostAccess: false,
      sslBump: false,
      enableDind: false,
      enableDlp: false,
      enableApiProxy: false,
      anthropicAutoCache: false,
      diagnosticLogs: false,
    },
    agentCommand: 'echo hello',
    logLevel: 'info',
    allowedDomains: ['github.com'],
    blockedDomains: [],
    localhostDetected: false,
    additionalEnv: {},
    volumeMounts: undefined,
    upstreamProxy: undefined,
    dnsServers: ['8.8.8.8'],
    dnsOverHttps: undefined,
    allowedUrls: undefined,
    memoryLimit: undefined,
    pidsLimit: undefined,
    agentImage: undefined,
    modelAliases: undefined,
    allowedModels: undefined,
    disallowedModels: undefined,
    maxAiCredits: undefined,
    modelMultipliers: undefined,
    defaultModelMultiplier: undefined,
    maxRuns: undefined,
    maxPermissionDenied: undefined,
    maxCacheMisses: undefined,
    resolvedCopilotApiTarget: undefined,
    resolvedCopilotApiBasePath: undefined,
    dockerHostPathPrefix: undefined,
    ...overrides,
  };
}

const ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'COPILOT_GITHUB_TOKEN',
  'COPILOT_PROVIDER_API_KEY',
  'COPILOT_PROVIDER_TYPE',
  'COPILOT_PROVIDER_BASE_URL',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GITHUB_TOKEN',
  'GH_TOKEN',
  'AWF_AUDIT_DIR',
  'AWF_SESSION_STATE_DIR',
  'OPENAI_API_TARGET',
  'OPENAI_API_BASE_PATH',
  'ANTHROPIC_API_TARGET',
  'ANTHROPIC_API_BASE_PATH',
  'GEMINI_API_TARGET',
  'GEMINI_API_BASE_PATH',
  'AWF_CAPTURE_BLOCKED_LLM_REQUESTS',
  'AWF_MAX_BLOCKED_CAPTURE_BYTES',
  'AWF_DEBUG_TOKENS',
  'AWF_TOKEN_LOG_DIR',
  'AWF_OPENAI_AUTH_SCHEME',
  'AWF_ANTHROPIC_AUTH_SCHEME',
  'AWF_AUTH_DATABRICKS_HOST',
  'AWF_AUTH_DATABRICKS_CLIENT_ID',
  'AWF_AUTH_TYPE',
  'AWF_AUTH_PROVIDER',
  'AWF_AUTH_OIDC_AUDIENCE',
] as const;

export function useBuildConfigEnv(): void {
  let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;

  beforeEach(() => {
    jest.clearAllMocks();
    // Snapshot and clear env vars that affect the output
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    // Restore original env vars
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });
}
