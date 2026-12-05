/**
 * Rate limiting configuration options.
 */

import type { RateLimitConfig } from './rate-limit';

export interface ModelCatalogueOptions {
  enabled?: boolean;
  offline?: boolean;
  source?: string;
  trustSource?: boolean;
  localSnapshot?: Record<string, unknown>;
  maxAgeSeconds?: number;
  refreshSeconds?: number;
  timeoutMs?: number;
  cacheDirectory?: string;
}

export interface RateLimitOptions {
  modelCatalogue?: ModelCatalogueOptions;
  /**
   * Rate limiting configuration for the API proxy sidecar
   *
   * Controls per-provider rate limits enforced by the API proxy before
   * requests are forwarded to upstream LLM APIs.
   *
   * @see RateLimitConfig
   */
  rateLimitConfig?: RateLimitConfig;

  /**
   * Maximum total AI credits allowed for the current AWF run.
   *
   * When set, the API proxy tracks AI credits across responses using
   * model-specific pricing and rejects additional requests once this limit is
   * reached. Unpriced models are allowed with a warning; unpriced usage is
   * excluded from totals, so actual spending may exceed this limit.
   */
  maxAiCredits?: number;

  /**
   * Default AI credits pricing for models not resolved by another pricing source.
   *
   * When the api-proxy encounters a model without resolvable pricing, it uses
   * these rates as a fallback. If not set, the request proceeds with a warning
   * and unpriced usage is excluded from AI-credit totals.
   *
   * Rates are per 1 million tokens in dollars. Reasoning tokens use the output
   * rate unless a distinct reasoning rate is supplied.
   *
   * @example { input: 3.0, output: 15.0, cachedInput: 0.3, cacheWrite: 3.75, reasoning: 15.0 }
   */
  defaultAiCreditsPricing?: {
    input: number;
    output: number;
    cachedInput?: number;
    cacheWrite?: number | null;
    reasoning?: number;
  };

  /** Provider/model pricing overlays in models.dev provider format. */
  apiProxyProviders?: Record<string, unknown>;

  /**
   * Versioned provider-scoped model prices supplied by the workflow compiler.
   * Rates use USD per million tokens and are consumed offline by the API proxy.
   */
  modelPricingCatalog?: {
    schemaVersion: 1;
    unit: 'USD_PER_1M_TOKENS';
    catalogId: string;
    version: string;
    providers: Record<string, {
      models: Record<string, {
        input: number;
        output: number;
        cachedInput: number;
        cacheWrite: number | null;
        reasoning: number;
      }>;
    }>;
  };

  /**
   * Model-specific multipliers used by the model multiplier cap.
   *
   * Keys are model names and values are positive numeric multipliers.
   * Resolution uses exact match first, then a hyphen-suffix prefix match
   * (for example `claude-opus-4.7` matches `claude-opus-4.7-20260501`).
   * Models that still do not match use `defaultModelMultiplier` when set,
   * otherwise the multiplier defaults to 1.
   */
  modelMultipliers?: Record<string, number>;

  /**
   * Default multiplier used for models not present in `modelMultipliers`.
   */
  defaultModelMultiplier?: number;

  /**
   * Maximum allowed model multiplier for the current AWF run.
   *
   * When set, the API proxy resolves each incoming request's model against the
   * configured `modelMultipliers` (and `defaultModelMultiplier`)
   * and rejects any request whose resolved multiplier exceeds this cap with
   * HTTP 400 and error type `model_multiplier_cap_exceeded`.
   *
   * This is a guardrail against unexpected pricing spikes from model routing
   * changes — for example, if an alias or fallback resolves to a much more
   * expensive model than intended.
   *
   * @example
   * // Allow models with multiplier ≤ 4 (e.g. claude-sonnet) but block
   * // models with multiplier > 4 (e.g. claude-opus at 27×).
   * maxModelMultiplierCap: 4
   */
  maxModelMultiplierCap?: number;

  /**
   * Maximum number of LLM invocations allowed for the current AWF run.
   *
   * When set, the API proxy counts each successful upstream LLM response and
   * rejects additional requests once this absolute limit is reached.
   */
  maxRuns?: number;

  /**
   * Maximum number of upstream permission-denied (401/403) responses allowed
   * for the current AWF run.
   *
   * When set, the API proxy counts upstream 401/403 responses and rejects
   * further requests once this threshold is reached, stopping the run early
   * to avoid wasting tokens on misconfigured or missing API credentials.
   * When unset, the guard is disabled and permission errors are not counted.
   */
  maxPermissionDenied?: number;

  /**
   * Maximum number of consecutive cache misses allowed for the current AWF run.
   *
   * A cache miss is counted only when a successful response reports
   * `input_tokens > 0` and `cache_read_tokens === 0`. Responses with
   * `cache_read_tokens > 0` reset the miss streak to zero.
   */
  maxCacheMisses?: number;

  /**
   * Enable runtime and AI-credit steering warnings in the API proxy.
   *
   * When true, the api-proxy injects advisory messages into the next eligible
   * outbound request at 80%, 90%, 95%, and 99% of configured budgets/deadlines.
   * Messages are not an interruption or guarantee of completion. When false
   * or unset, no steering messages are injected. The CLI sets this to true
   * unless `apiProxy.steering.budget: false`, `apiProxy.enableTokenSteering:
   * false`, or `--no-steering-budget` turns budget steering off.
   */
  enableTokenSteering?: boolean;
  /** Absolute Unix timestamp in milliseconds for advisory time notices only. */
  timeoutSteeringDeadlineMs?: number;
}
