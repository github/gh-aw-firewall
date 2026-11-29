/**
 * API proxy model routing and selection options.
 */

export interface ApiProxyModelOptions {
  /**
   * Automatic same-provider coding-tier runtime recovery policy for the API proxy.
   *
   * When enabled (and no explicit `fallbackModels` chain is configured), retired
   * or unavailable concrete models recover automatically using AWF's shared
   * coding-tier ranking. Legacy `strategy` values such as `'middle_power'` are
   * accepted as a deprecated no-op with a startup warning.
   *
   * @default { enabled: true, excludeEngines: [] }
   */
  modelFallback?: {
    enabled?: boolean;
    /** @deprecated Accepted as a no-op for backward compatibility; runtime recovery uses coding-tier order. */
    strategy?: 'middle_power';
    excludeEngines?: string[];
  };

  /**
   * Ordered list of concrete model IDs the API proxy retries with when the
   * requested model fails with a model-specific error.
   *
   * Eligible failures: upstream 5xx, a connection error/timeout before any
   * response, or a 400/404 reporting the model as unsupported, not found, or
   * not accessible. 401, 403, and 429 never trigger a fallback. The proxy
   * rewrites the request model and records the model actually used in
   * token-usage logs (`model` plus a `model_fallback` object).
   *
   * Entries qualified with another configured provider (`openai/…`,
   * `anthropic/…`, `copilot/…`) switch the upstream provider too, translating
   * the request and response protocol so the agent's live session continues.
   *
   * - Config: `apiProxy.fallbackModels`
   * - Environment variable: `AWF_FALLBACK_MODELS` (JSON array, internal)
   *
   * @example ['openai/gpt-5.4', 'anthropic/claude-sonnet-4.6']
   */
  fallbackModels?: string[];

  /**
   * Model alias map for the API proxy sidecar
   *
   * When enableApiProxy is true and model aliases are configured, the proxy
   * intercepts POST/PUT/PATCH request bodies containing a "model" field and rewrites
   * the model name using the alias resolution chain before forwarding to upstream.
   *
   * Alias map format: each key is an alias name (or "" for the default policy),
   * and the value is an ordered list of candidates. Candidates can be:
   * - "provider/modelpattern" — match against available models for that provider
   *   using case-insensitive glob patterns (* wildcard)
   * - "alias-name" — recursively expand another alias (loop detection applies)
   *
   * Resolution picks the highest-version matching model (semver semantics).
   * Only models for the receiving provider's port are considered (e.g., the
   * Copilot proxy at port 10002 only matches "copilot/*" patterns).
   *
   * Set via the `apiProxy.models` section of the AWF config file.
   *
   * @example
   * ```json
   * {
   *   "sonnet": ["copilot/*sonnet*", "anthropic/*sonnet*"],
   *   "gpt-5-codex": ["copilot/gpt-5*-codex", "openai/gpt-5*-codex"],
   *   "": ["sonnet", "gpt-5-codex"]
   * }
   * ```
   */
  modelAliases?: Record<string, string[]>;

  /**
   * Allowlist of permitted models for the API proxy sidecar.
   *
   * When set, only models whose names match at least one glob pattern in this
   * list are permitted. Requests for any other model are rejected with HTTP 403.
   * The check is applied both when resolving aliases (policy-violating candidates
   * are excluded from alias resolution) and when forwarding inference requests
   * (the final resolved model is validated against the policy).
   *
   * Uses case-insensitive glob matching with `*` as a wildcard.
   * Evaluated after `disallowedModels` — a model matching the denylist is always
   * rejected even if it also matches the allowlist.
   *
   * - Config: `apiProxy.allowedModels`
   * - Environment variable: `AWF_ALLOWED_MODELS` (JSON array, internal)
   *
   * @example ['*sonnet*', '*haiku*']
   */
  allowedModels?: string[];

  /**
   * Denylist of prohibited models for the API proxy sidecar.
   *
   * Models matching any glob pattern in this list are rejected with HTTP 403,
   * regardless of the `allowedModels` allowlist. The check is applied both
   * during alias resolution and when forwarding inference requests.
   *
   * Uses case-insensitive glob matching with `*` as a wildcard.
   *
   * - Config: `apiProxy.disallowedModels`
   * - Environment variable: `AWF_DISALLOWED_MODELS` (JSON array, internal)
   *
   * @example ['*opus*', 'gpt-5*']
   */
  disallowedModels?: string[];

  /**
   * Expected model name for pre-startup validation.
   *
   * When set, the API proxy validates at startup that this model is available
   * in at least one configured provider's model catalogue. If the model is not
   * found (retired, restricted, or misspelled), a clear `model_unavailable_at_startup`
   * diagnostic is emitted. This does not block proxy startup.
   *
   * - Config: `apiProxy.requestedModel`
   * - Environment variable: `AWF_REQUESTED_MODEL` (internal; set by AWF CLI)
   *
   * @example 'gpt-4o'
   */
  requestedModel?: string;
}
