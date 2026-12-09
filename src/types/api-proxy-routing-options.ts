/**
 * API proxy upstream routing and target customization options.
 */

export type ModelRoutingGoal = 'cost';
export type ModelRoutingMode = 'economy' | 'balanced' | 'robust' | 'auto';
export type ModelRoutingProvider = 'copilot' | 'openai' | 'anthropic';
export type ModelRoutingEndpoint = '/responses' | '/chat/completions' | '/v1/messages';
export type ModelRoutingEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface ModelRoutingConfig {
  provider?: ModelRoutingProvider;
  candidateModels?: string[];
  /**
   * Optional unordered list of inference endpoints the workflow's engine speaks.
   * When set, AWF keeps only choices served on one of these endpoints in the candidate pool
   * and selects each candidate's protocol from this list.
   */
  endpoints?: ModelRoutingEndpoint[];
  /**
   * Optional unordered list of reasoning effort values the workflow's engine driver supports.
   * When set, AWF keeps only reasoning choices whose effort is in this list while keeping
   * naturally effort-free models eligible unless `allowNoEffort` is `false`.
   */
  supportedEfforts?: ModelRoutingEffort[];
  /**
   * Whether naturally effort-free models remain eligible in the candidate pool.
   * Defaults to `true`.
   */
  allowNoEffort?: boolean;
  /** Request a private shortlist of up to this many distinct eligible bases (1 through 32). */
  topK?: number;
  /**
   * Host path to gh-aw's evidence summary for adaptive selection. AWF reads it once before the
   * agent starts and stages a private copy; the file must not be in an agent-visible path.
   */
  adaptiveSummaryFile?: string;
  /**
   * Host path to a private JSON file mapping routed sub-agent role names (1 to 16 entries,
   * excluding reserved `main`) to their static prompt conversation and explicit provider binding
   * (`copilot`, `openai`, or `anthropic`). Must not be in an agent-visible path.
   */
  subagentsFile?: string;
  objective?: {
    goal: ModelRoutingGoal;
    mode: ModelRoutingMode;
  };
  task?: {
    conversationFile: string;
  };
}

export interface ModelRoutingBootstrapState {
  root: string;
  inputDir: string;
  outputDir: string;
  /** Staged main-agent task conversation, when `task` is configured. */
  inputFile?: string;
  containerInputFile?: string;
  containerOutputDir: string;
  /** Staged copy of the adaptive evidence summary, when `adaptiveSummaryFile` is configured. */
  adaptiveInputFile?: string;
  containerAdaptiveInputFile?: string;
  /** Staged copy of the sub-agent prompts file, when `subagentsFile` is configured. */
  subagentsInputFile?: string;
  containerSubagentsInputFile?: string;
}

export interface ApiProxyRoutingOptions {
  /** Explicit experimental opt-in required for task-level model routing. */
  experimentalModelRouting?: boolean;

  /**
   * Optional task-level model routing configuration.
   *
   * Routing requires both this value and `experimentalModelRouting: true`.
   * Set via config file paths `apiProxy.routing` and `experimental.modelRouting`.
   */
  modelRouting?: ModelRoutingConfig;

  /**
   * Host-side routing file-channel state created before Compose generation.
   *
   * This is intentionally not part of the user-facing config surface. It is set
   * only by the trusted CLI bootstrap path after validating and staging the
   * routing conversation.
   *
   * @internal
   */
  modelRoutingBootstrap?: ModelRoutingBootstrapState;

  /**
   * Host path to an additional CA certificate for api-proxy upstream TLS.
   *
   * When set, the file is mounted read-only into the api-proxy sidecar and
   * exposed through `NODE_EXTRA_CA_CERTS` so Node.js trusts private or
   * corporate CAs in addition to its built-in root store.
   *
   * Can be set via:
   * - Config path: `apiProxy.caCert`
   * - CLI flag: `--api-proxy-ca-cert <path>`
   *
   * @default undefined
   * @example '/tmp/awf/upstream-ca.crt'
   */
  apiProxyCaCert?: string;

  /**
   * Copilot BYOK provider type hint forwarded to the API proxy sidecar.
   *
   * When set, the sidecar uses this hint to select provider-specific behavior
   * (for example, Azure OpenAI `api-key` header handling).
   *
   * Can be set via:
   * - Config path: `apiProxy.modelRouter.providerType`
   * - Environment variable: `COPILOT_PROVIDER_TYPE`
   *
   * @default undefined
   */
  copilotProviderType?: string;

  /**
   * Copilot BYOK provider base URL forwarded to the API proxy sidecar.
   *
   * This points the sidecar at a model router or Copilot-compatible upstream
   * endpoint (for example, OpenRouter or Azure OpenAI deployment URLs).
   *
   * Can be set via:
   * - Config path: `apiProxy.modelRouter.baseUrl`
   * - Environment variable: `COPILOT_PROVIDER_BASE_URL`
   *
   * @default undefined
   */
  copilotProviderBaseUrl?: string;

  /**
   * Target hostname for GitHub Copilot API requests (used by API proxy sidecar)
   *
   * When enableApiProxy is true, this hostname is passed to the Node.js sidecar
   * as `COPILOT_API_TARGET`. The proxy will forward Copilot API requests to this host
   * instead of the default `api.githubcopilot.com`.
   *
   * Useful for GitHub Enterprise Server (GHES) deployments where the Copilot API
   * endpoint differs from the public default.
   *
   * Can be set via:
   * - CLI flag: `--copilot-api-target <host>`
   * - Environment variable: `COPILOT_API_TARGET`
   *
   * @default 'api.githubcopilot.com'
   * @example
   * ```bash
   * awf --enable-api-proxy --copilot-api-target api.github.mycompany.com -- command
   * ```
   */
  copilotApiTarget?: string;

  /**
   * Base path prefix for GitHub Copilot API requests (used by API proxy sidecar)
   *
   * When set, this path is prepended to upstream Copilot requests. This enables
   * BYOK providers that expose Copilot-compatible APIs behind a prefixed endpoint
   * (for example, `https://router.example.com/api/v1`).
   *
   * Can be set via:
   * - Environment variable: `COPILOT_API_BASE_PATH`
   * - Auto-derived from `COPILOT_PROVIDER_BASE_URL` path when present
   *
   * @default ''
   * @example '/api/v1'
   */
  copilotApiBasePath?: string;

  /**
   * Supplemental headers for Copilot BYOK upstream requests (non-sensitive).
   *
   * When set, these headers are JSON-encoded and passed to the API proxy as
   * `AWF_BYOK_EXTRA_HEADERS`. They are only applied by the sidecar when
   * `COPILOT_PROVIDER_API_KEY` is in use.
   *
   * Set via config file path `apiProxy.targets.copilot.extraHeaders`.
   *
   * @default undefined
   */
  copilotByokExtraHeaders?: Record<string, string>;

  /**
   * Supplemental JSON body fields for Copilot BYOK upstream requests (non-sensitive).
   *
   * When set, these fields are JSON-encoded and passed to the API proxy as
   * `AWF_BYOK_EXTRA_BODY_FIELDS`. They are only applied by the sidecar when
   * `COPILOT_PROVIDER_API_KEY` is in use.
   *
   * Set via config file path `apiProxy.targets.copilot.extraBodyFields`.
   *
   * @default undefined
   */
  copilotByokExtraBodyFields?: Record<string, string>;

  /**
   * Opt-in session identifier injected on Copilot BYOK upstream requests.
   *
   * When set, this value is forwarded to the API proxy as
   * `AWF_PROVIDER_SESSION_ID`. The Copilot adapter then injects it as a
   * default `x-session-id` request header and `session_id` body field
   * (unless those keys are already set via `copilotByokExtraHeaders` /
   * `copilotByokExtraBodyFields`). This is a GitHub Copilot API
   * convention; strict OpenAI-compatible servers (e.g. Azure OpenAI) reject
   * the unknown `session_id` body field with HTTP 400, so this field must
   * be set explicitly by the caller and is never auto-derived from
   * `GITHUB_RUN_ID`.
   *
   * Set via config file path `apiProxy.targets.copilot.sessionId`.
   *
   * @default undefined
   */
  copilotByokSessionId?: string;

  /**
   * Target hostname for OpenAI API requests (used by API proxy sidecar)
   *
   * When enableApiProxy is true, this hostname is passed to the Node.js sidecar
   * as `OPENAI_API_TARGET`. The proxy will forward OpenAI API requests to this host
   * instead of the default `api.openai.com`.
   *
   * Useful for custom OpenAI-compatible endpoints (e.g., Azure OpenAI, internal
   * LLM routers, vLLM, TGI) where the API endpoint differs from the public default.
   *
   * Can be set via:
   * - CLI flag: `--openai-api-target <host>`
   * - Environment variable: `OPENAI_API_TARGET`
   *
   * @default 'api.openai.com'
   * @example
   * ```bash
   * awf --enable-api-proxy --openai-api-target llm-router.internal.example.com -- command
   * ```
   */
  openaiApiTarget?: string;

  /**
   * Name of a runner environment variable holding the OpenAI-compatible base URL.
   *
   * The variable is read on the runner (never inside the agent container) and the
   * resolved URL is validated before containers start. Its host is added to the
   * sensitive Squid allowlist and configured as the api-proxy OpenAI target, while
   * the value itself is kept out of the agent environment, logs and artifacts.
   *
   * Takes precedence over `openaiApiTarget` / `openaiApiBasePath` when set.
   *
   * Can be set via:
   * - Config path: `apiProxy.targets.openai.baseUrlEnv`
   * - CLI flag: `--openai-base-url-env <name>`
   * - Environment variable: `OPENAI_BASE_URL_ENV`
   *
   * @default undefined
   * @example 'CODEX_LB_BASE_URL'
   */
  openaiBaseUrlEnv?: string;

  /**
   * Base path prefix for OpenAI API requests (used by API proxy sidecar)
   *
   * When set, this path is prepended to every upstream request path so that
   * endpoints which require a URL prefix (e.g. Databricks serving endpoints,
   * Azure OpenAI deployments) work correctly.
   *
   * Can be set via:
   * - CLI flag: `--openai-api-base-path <path>`
   * - Environment variable: `OPENAI_API_BASE_PATH`
   *
   * @default ''
   * @example '/serving-endpoints'
   * @example '/openai/deployments/gpt-4'
   */
  openaiApiBasePath?: string;

  /**
   * Target hostname for Anthropic API requests (used by API proxy sidecar)
   *
   * When enableApiProxy is true, this hostname is passed to the Node.js sidecar
   * as `ANTHROPIC_API_TARGET`. The proxy will forward Anthropic API requests to this host
   * instead of the default `api.anthropic.com`.
   *
   * Useful for custom Anthropic-compatible endpoints (e.g., internal LLM routers)
   * where the API endpoint differs from the public default.
   *
   * Can be set via:
   * - CLI flag: `--anthropic-api-target <host>`
   * - Environment variable: `ANTHROPIC_API_TARGET`
   *
   * @default 'api.anthropic.com'
   * @example
   * ```bash
   * awf --enable-api-proxy --anthropic-api-target llm-router.internal.example.com -- command
   * ```
   */
  anthropicApiTarget?: string;

  /**
   * Base path prefix for Anthropic API requests (used by API proxy sidecar)
   *
   * When set, this path is prepended to every upstream request path so that
   * endpoints which require a URL prefix work correctly.
   *
   * Can be set via:
   * - CLI flag: `--anthropic-api-base-path <path>`
   * - Environment variable: `ANTHROPIC_API_BASE_PATH`
   *
   * @default ''
   * @example '/anthropic'
   */
  anthropicApiBasePath?: string;

  /**
   * Target hostname for Google Gemini API requests (used by API proxy sidecar)
   *
   * When enableApiProxy is true, this hostname is passed to the Node.js sidecar
   * as `GEMINI_API_TARGET`. The proxy will forward Gemini API requests to this host
   * instead of the default `generativelanguage.googleapis.com`.
   *
   * Can be set via:
   * - CLI flag: `--gemini-api-target <host>`
   * - Environment variable: `GEMINI_API_TARGET`
   *
   * @default 'generativelanguage.googleapis.com'
   * @example
   * ```bash
   * awf --enable-api-proxy --gemini-api-target custom-gemini-endpoint.example.com -- command
   * ```
   */
  geminiApiTarget?: string;

  /**
   * Base path prefix for Google Gemini API requests (used by API proxy sidecar)
   *
   * When set, this path is prepended to every upstream request path so that
   * endpoints which require a URL prefix work correctly.
   *
   * Can be set via:
   * - CLI flag: `--gemini-api-base-path <path>`
   * - Environment variable: `GEMINI_API_BASE_PATH`
   *
   * @default ''
   */
  geminiApiBasePath?: string;

  /**
   * Target hostname for Google Vertex AI API requests (used by API proxy sidecar)
   *
   * Overrides the default `aiplatform.googleapis.com` target when set. Useful
   * for region-specific endpoints or private API Gateway endpoints.
   *
   * Can be set via:
   * - CLI flag: `--vertex-api-target <host>`
   * - Environment variable: `VERTEX_API_TARGET`
   *
   * @default 'aiplatform.googleapis.com'
   * @example
   * ```bash
   * awf --enable-api-proxy --vertex-api-target us-central1-aiplatform.googleapis.com -- command
   * ```
   */
  vertexApiTarget?: string;

  /**
   * Base path prefix for Google Vertex AI API requests (used by API proxy sidecar)
   *
   * When set, this path is prepended to every upstream request path.
   *
   * Can be set via:
   * - CLI flag: `--vertex-api-base-path <path>`
   * - Environment variable: `VERTEX_API_BASE_PATH`
   *
   * @default ''
   */
  vertexApiBasePath?: string;
}
