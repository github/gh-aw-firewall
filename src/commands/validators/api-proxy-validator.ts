import { WrapperConfig } from '../../types';
import { logger } from '../../logger';
import {
  validateApiProxyConfig,
  emitApiProxyTargetWarnings,
  emitCliProxyStatusLogs,
  warnClassicPATWithCopilotModel,
} from '../../api-proxy-config';
import { validateCopilotModel } from '../../copilot-model';
import { getLowerCaseProcessEnvValue } from '../../env-utils';
import { readEnvVarFromEnvFiles } from '../../parsers/env-parsers';
import * as githubEnv from '../../github-env';
import { NetworkOptionsResult } from './network-options';
import { AgentOptionsResult } from './agent-options';
import { resolveCopilotBrokerRuntime } from '../../copilot-token-broker';
import { selectHarness } from '../../model-information-contract/harness-observation';
import type { EligibilityInput } from '../../model-information-contract/eligibility';
import { supportsDockerHarnessObservation } from '../../docker-harness-observation';
import { resolveDatabricksOidcHost } from '../../api-proxy-config-validation';
import { isAnthropicAzureOidcConfigured } from '../../services/credentials/anthropic-credential-env';

// Pre-flight warnings must not fail on env files that agent-option validation
// reports separately (missing/unreadable paths or non-string entries). Only
// expected filesystem read failures are skipped; anything else propagates.
function resolvePreflightEnvFileConfig(config: WrapperConfig): WrapperConfig {
  const envFile: unknown = config.envFile;
  if (envFile === undefined || envFile === null || envFile === '') return config;
  const candidates = Array.isArray(envFile) ? envFile : [envFile];
  if (typeof envFile === 'string' && candidates.length === 1) {
    try {
      githubEnv.readEnvFile(envFile);
      return config;
    } catch (error) {
      if (!isEnvFileReadError(error)) throw error;
      logger.debug(`Skipping unreadable env file during API proxy pre-flight: ${envFile} (${error.code})`);
      return { ...config, envFile: undefined };
    }
  }

  const fileEnv: Record<string, string> = {};
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || candidate.trim() === '') {
      logger.debug('Skipping non-string env file entry during API proxy pre-flight');
      continue;
    }
    try {
      Object.assign(fileEnv, githubEnv.readEnvFile(candidate));
    } catch (error) {
      if (!isEnvFileReadError(error)) throw error;
      logger.debug(`Skipping unreadable env file during API proxy pre-flight: ${candidate} (${error.code})`);
    }
  }
  return { ...config, envFile: undefined, additionalEnv: { ...fileEnv, ...config.additionalEnv } };
}

function isEnvFileReadError(error: unknown): error is NodeJS.ErrnoException & { code: string } {
  // Duck-typed: fs errors may originate from another realm (e.g. under Jest).
  return typeof error === 'object' && error !== null
    && typeof (error as NodeJS.ErrnoException).code === 'string'
    && typeof (error as NodeJS.ErrnoException).syscall === 'string';
}

/**
 * Validates and logs the API proxy configuration.  Emits warnings for missing
 * keys and target-domain mismatches. This guard is not expected to call
 * `process.exit(1)` (warnings only).
 */
export function validateApiProxyOptions(
  config: WrapperConfig,
  networkOptions: NetworkOptionsResult,
): void {
  resolveCopilotBrokerRuntime(config);
  // Validate and warn about API proxy configuration
  // Pass booleans (not actual keys) to prevent sensitive data flow to logger.
  // `copilotByokDirect` means the user supplied COPILOT_PROVIDER_API_KEY for direct-BYOK
  // mode (Azure Foundry, OpenRouter, etc.) without a GitHub token; the sidecar still
  // routes through it, so for "is there a Copilot path?" purposes either signal counts.
  const copilotByokDirect = !!config.copilotProviderApiKey;
  // Detect Anthropic WIF (GitHub OIDC) auth: the sidecar performs the OIDC token
  // exchange so no static ANTHROPIC_API_KEY is required.
  const hasAnthropicWif =
    getLowerCaseProcessEnvValue('AWF_AUTH_TYPE') === 'github-oidc' &&
    getLowerCaseProcessEnvValue('AWF_AUTH_PROVIDER') === 'anthropic';
  const hasDatabricksOidc = !!resolveDatabricksOidcHost(config);
  const hasAnthropicAzureOidc = !!config.enableApiProxy
    && isAnthropicAzureOidcConfigured(resolvePreflightEnvFileConfig(config));
  const apiProxyValidation = validateApiProxyConfig(
    config.enableApiProxy || false,
    !!config.openaiApiKey,
    !!config.anthropicApiKey,
    !!config.copilotGithubToken || copilotByokDirect || config.copilotTokenBroker === true,
    !!config.geminiApiKey,
    hasAnthropicWif,
    !!config.googleApiKey,
    hasDatabricksOidc,
    hasAnthropicAzureOidc,
  );

  // Log API proxy status at info level for visibility
  if (config.enableApiProxy) {
    const copilotStatus = config.copilotTokenBroker ? 'true (token-broker)' : config.copilotGithubToken
      ? 'true (github-token)'
      : copilotByokDirect
        ? 'true (byok-direct)'
        : 'false';
    const anthropicStatus = config.anthropicApiKey
      ? 'true'
      : hasAnthropicWif
        ? 'true (wif)'
        : hasAnthropicAzureOidc
          ? 'true (azure-oidc)'
          : 'false';
    logger.info(
      `API proxy enabled: OpenAI=${!!config.openaiApiKey}, Anthropic=${anthropicStatus}, Copilot=${copilotStatus}, Gemini=${!!config.geminiApiKey}, Vertex=${!!config.googleApiKey}`,
    );
  }

  for (const warning of apiProxyValidation.warnings) {
    logger.warn(warning);
  }
  for (const msg of apiProxyValidation.debugMessages) {
    logger.debug(msg);
  }

  // Warn if custom API targets are not in --allow-domains
  emitApiProxyTargetWarnings(config, networkOptions.allowedDomains, logger.warn.bind(logger));

  // Log CLI proxy status
  emitCliProxyStatusLogs(config, logger.info.bind(logger), logger.warn.bind(logger));
}

/**
 * Recursively resolves an alias key to its first concrete (non-wildcard) model
 * name, following nested alias references with cycle detection.
 *
 * Resolution rules for each pattern:
 *   - Contains `*`         → runtime wildcard, skip.
 *   - Contains `/`         → provider-scoped (e.g. `copilot/gpt-4.1`), cannot
 *                            be validated without provider context, skip.
 *   - Matches an alias key  → nested alias reference, recurse.
 *   - Otherwise             → plain concrete model name, return it.
 *
 * @param aliasKey  Alias name to start resolution from (case-insensitive).
 * @param aliases   Full alias map (values are arrays of patterns).
 * @param visited   Accumulates visited keys for cycle detection; callers should
 *                  not pass this argument — it is used by recursive calls only.
 * @returns The first concrete model name found, or `undefined` when all paths
 *          are wildcards, provider-scoped, or form a cycle.
 */
function resolveAliasToFirstConcrete(
  aliasKey: string,
  aliases: Record<string, string[]>,
  visited: Set<string> = new Set(),
): string | undefined {
  const normalizedKey = aliasKey.toLowerCase();

  // Cycle guard
  if (visited.has(normalizedKey)) return undefined;
  visited.add(normalizedKey);

  // Pre-compute the set of lowercased alias keys once to avoid repeated
  // Object.keys() calls inside the pattern loop.
  const aliasKeySet = new Set(Object.keys(aliases).map(k => k.toLowerCase()));

  // Find the alias entry (case-insensitive); destructure to get the patterns.
  const entry = Object.entries(aliases).find(([k]) => k.toLowerCase() === normalizedKey);
  if (!entry) return undefined;

  for (const pattern of entry[1]) {
    // Runtime wildcard — cannot validate at preflight
    if (pattern.includes('*')) continue;

    // Provider-scoped pattern (e.g. "copilot/gpt-4.1") — unvalidatable without
    // provider context, skip.
    if (pattern.includes('/')) continue;

    // Nested alias reference — recurse with a snapshot of the visited set so
    // that sibling patterns after a failed/cyclic branch remain reachable.
    // (Passing `visited` directly would mark siblings visited during a failed
    // branch and incorrectly skip them on subsequent iterations.)
    if (aliasKeySet.has(pattern.toLowerCase())) {
      const resolved = resolveAliasToFirstConcrete(pattern, aliases, new Set(visited));
      if (resolved !== undefined) return resolved;
      continue;
    }

    // Plain concrete model name
    return pattern;
  }

  return undefined;
}

function configuredCopilotModel(config: WrapperConfig, additionalEnv = config.additionalEnv): string | undefined {
  return (additionalEnv?.COPILOT_MODEL ??
    readEnvVarFromEnvFiles((config as { envFile?: unknown }).envFile, 'COPILOT_MODEL') ??
    (config.envAll ? process.env.COPILOT_MODEL : undefined))?.trim();
}

function hasCustomCopilotProvider(config: WrapperConfig): boolean {
  return !!(config.copilotProviderBaseUrl ||
    config.additionalEnv?.COPILOT_PROVIDER_BASE_URL ||
    readEnvVarFromEnvFiles((config as { envFile?: unknown }).envFile, 'COPILOT_PROVIDER_BASE_URL') ||
    (config.envAll ? process.env.COPILOT_PROVIDER_BASE_URL : undefined));
}

/** Recheck concrete CLI targets after a supported backend becomes observable. */
export function validateObservedCopilotHarness(
  config: WrapperConfig,
  evidence: Omit<EligibilityInput, 'identity' | 'scope'>,
): void {
  const model = configuredCopilotModel(config);
  if (!model || hasCustomCopilotProvider(config) ||
      !(config.copilotGithubToken || config.copilotProviderApiKey) ||
      Object.keys(config.modelAliases || {}).some(key => key.toLowerCase() === model.toLowerCase())) return;
  const result = validateCopilotModel(model, evidence);
  if (!result.valid && result.eligibility && !result.eligibility.admitted) throw new Error(result.message);
}

/**
 * Resolves the effective `COPILOT_MODEL` value (from `--env`, env-file, or host
 * env when `--env-all` is active), warns on classic-PAT usage, and validates
 * against the offline catalog. Unknown active models are deferred to runtime
 * provider discovery when the API proxy is enabled.
 * Calls `process.exit(1)` on any failure.
 */
export function validateCopilotModelOption(
  config: WrapperConfig,
  agentOptions: AgentOptionsResult,
): void {
  // Check if COPILOT_MODEL is set via --env/-e flags, --env-file, or host env (when --env-all is active)
  const copilotModel = configuredCopilotModel(config, agentOptions.additionalEnv);
  warnClassicPATWithCopilotModel(
    config.copilotGithubToken?.startsWith('ghp_') ?? false,
    !!copilotModel,
    logger.warn.bind(logger),
  );

  const selectedHarness = selectHarness(config.agentCommand)?.name;
  const selection = { selectedHarness };
  const deferredToReadyRuntime = (result: ReturnType<typeof validateCopilotModel>): boolean =>
    !result.valid && result.eligibility?.harness === 'unverified' &&
    result.eligibility.status === 'unknown' && selectedHarness === 'copilot-cli' &&
    (config.containerRuntime === 'cloud-hypervisor' || supportsDockerHarnessObservation(config));
  if (
    copilotModel &&
    !hasCustomCopilotProvider(config) &&
    (config.copilotGithubToken || config.copilotProviderApiKey)
  ) {
    // Check whether COPILOT_MODEL is a runtime alias key.  Aliases are resolved
    // later by the api-proxy using AWF_MODEL_ALIASES.  Recursively resolve the
    // alias chain (with cycle protection) to find the first concrete model name
    // and validate it at preflight so that misconfigured alias chains are caught
    // early.  If the chain contains only wildcards or provider-scoped patterns,
    // validation is skipped — the actual model is only known at request time.
    const isAlias = !!config.modelAliases &&
      Object.keys(config.modelAliases).some(k => k.toLowerCase() === copilotModel.toLowerCase());

    if (isAlias) {
      // Recursively resolve to the first concrete model name and validate it.
      // COPILOT_MODEL is left as the alias name so the api-proxy can perform
      // its own availability-aware resolution at request time.
      const firstConcrete = resolveAliasToFirstConcrete(copilotModel, config.modelAliases!);
      if (firstConcrete !== undefined) {
        const aliasValidation = validateCopilotModel(firstConcrete, selection);
        if (!aliasValidation.valid) {
          if (config.enableApiProxy && aliasValidation.eligibility?.harness === 'unverified' &&
              aliasValidation.eligibility.status === 'unknown') {
            logger.debug(`Alias '${copilotModel}' harness compatibility will be checked by runtime candidate eligibility`);
            return;
          }
          if (aliasValidation.reason === 'retired' || !config.enableApiProxy) {
            logger.error(
              `Error: alias '${copilotModel}' resolves to model '${firstConcrete}' which is ${aliasValidation.reason === 'retired' ? 'retired or unsupported' : 'unsupported or unrecognized by this AWF version'}.`,
            );
            logger.error(aliasValidation.message);
            process.exit(1);
          }
          logger.info(
            `Alias '${copilotModel}' targets model '${firstConcrete}', which is not in this AWF version's offline catalog; deferring validation to runtime provider discovery`,
          );
        }
      }
      // Alias is valid (or all paths are wildcards/provider-scoped) — leave
      // COPILOT_MODEL as the alias name for the api-proxy.
    } else {
      // Not an alias: validate and normalise the concrete model name directly.
      const validation = validateCopilotModel(copilotModel, selection);
      if (!validation.valid && !deferredToReadyRuntime(validation)) {
        if (validation.reason === 'retired' || !config.enableApiProxy || validation.eligibility) {
          logger.error(validation.message);
          process.exit(1);
        }
        logger.info(
          `COPILOT_MODEL '${copilotModel}' is not in this AWF version's offline catalog; deferring validation to runtime provider discovery`,
        );
        config.additionalEnv = {
          ...(config.additionalEnv ?? {}),
          COPILOT_MODEL: copilotModel,
        };
        return;
      }

      const resolvedModel = validation.valid ? validation.resolvedModel :
        validation.eligibility?.identity?.rawId || copilotModel;
      if (!validation.valid) {
        logger.debug(`COPILOT_MODEL '${copilotModel}' awaits actual-environment harness observation`);
      }
      if (resolvedModel !== copilotModel) {
        logger.info(
          `Normalized COPILOT_MODEL value '${copilotModel}' -> '${resolvedModel}'`,
        );
      }
      config.additionalEnv = {
        ...(config.additionalEnv ?? {}),
        COPILOT_MODEL: resolvedModel,
      };
    }
  }
}

/** @internal Exported only for unit tests — not part of the public API. */
// ts-prune-ignore-next
export const testHelpers = { resolveAliasToFirstConcrete };
