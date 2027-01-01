import { LogLevel } from '../../types';
import { logger } from '../../logger';
import {
  validateAnthropicCacheTailTtl,
} from '../../api-proxy-config';
import {
  parseModelMultipliersCli,
  parseMemoryLimit,
  parsePidsLimit,
} from '../../option-parsers';
import { processAgentImageOption } from '../../domain-utils';
import { parseAiCreditSuffix } from '../../ai-credits';

/**
 * The result produced by {@link validateLogAndLimits}.
 */
export interface LogAndLimitsResult {
  logLevel: LogLevel;
  modelAliases: Record<string, string[]> | undefined;
  allowedModels: string[] | undefined;
  disallowedModels: string[] | undefined;
  maxAiCredits: number | undefined;
  modelMultipliers: Record<string, number> | undefined;
  defaultModelMultiplier: number | undefined;
  maxModelMultiplierCap?: number;
  maxRuns: number | undefined;
  maxPermissionDenied: number | undefined;
  maxCacheMisses: number | undefined;
  memoryLimit: string | undefined;
  pidsLimit: number | undefined;
  agentImage: string | undefined;
}

type ValidatorOptions = Record<string, unknown>;

type ModelMultiplierOptionsResult = Pick<
  LogAndLimitsResult,
  | 'modelAliases'
  | 'allowedModels'
  | 'disallowedModels'
  | 'maxAiCredits'
  | 'modelMultipliers'
  | 'defaultModelMultiplier'
  | 'maxModelMultiplierCap'
>;

type RunLimitsResult = Pick<
  LogAndLimitsResult,
  'maxRuns' | 'maxPermissionDenied' | 'maxCacheMisses'
>;

function exitValidationError(message: string): never {
  console.error(message);
  process.exit(1);
}

function parseOptionalNumber(option: string | number | undefined): number | undefined {
  return option !== undefined ? Number(option) : undefined;
}

function parseMaxAiCredits(option: unknown): number | undefined {
  if (option === undefined) return undefined;
  const suffix = parseAiCreditSuffix(option);
  if (suffix.recognized && 'error' in suffix) {
    exitValidationError(`Error: Invalid maxAiCredits value (${suffix.error})`);
  }
  const value = suffix.recognized
    ? suffix.value
    : typeof option === 'number' || (typeof option === 'string' && option.trim() !== '')
      ? Number(option)
      : NaN;
  if (!Number.isFinite(value) || (value < 0 && value !== -1)) {
    exitValidationError(
      'Error: Invalid maxAiCredits value (must be a positive number or whole-number K/M suffix, or -1 or 0 to disable the configured budget)',
    );
  }
  return value === -1 || value === 0 ? undefined : value;
}

function validatePositiveIntegerOption(optionName: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isInteger(value) || value <= 0)) {
    exitValidationError(`Error: Invalid ${optionName} value (must be a positive integer)`);
  }
}

function validatePositiveNumberOption(optionName: string, value: number | undefined): void {
  if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
    exitValidationError(`Error: Invalid ${optionName} value (must be > 0)`);
  }
}

function validateModelMultiplierOptions(options: ValidatorOptions): ModelMultiplierOptionsResult {
  // Model aliases may be injected via config file (not a Commander option),
  // so access through a Record cast with a proper type annotation.
  const modelAliases = options.modelAliases as Record<string, string[]> | undefined;
  const allowedModels = options.allowedModels as string[] | undefined;
  const disallowedModels = options.disallowedModels as string[] | undefined;
  const defaultModelMultiplierOption = options.defaultModelMultiplier as string | number | undefined;
  // Config-file multipliers (already a Record<string, number>)
  const configFileMultipliers = options.modelMultipliers as
    | Record<string, number>
    | undefined;
  // CLI multipliers via --max-model-multiplier (model:multiplier,... format)
  const maxModelMultiplierRaw = options.maxModelMultiplier as string | undefined;
  let cliMultipliers: Record<string, number> | undefined;
  if (maxModelMultiplierRaw !== undefined) {
    const parsed = parseModelMultipliersCli(maxModelMultiplierRaw);
    if ('error' in parsed) {
      exitValidationError(`Error: ${parsed.error}`);
    }
    cliMultipliers = parsed.multipliers;
  }

  const modelMultipliers =
    configFileMultipliers || cliMultipliers
      ? { ...configFileMultipliers, ...cliMultipliers }
      : undefined;
  const maxAiCredits = parseMaxAiCredits(options.maxAiCredits);
  const defaultModelMultiplier = parseOptionalNumber(defaultModelMultiplierOption);
  const maxModelMultiplierCap = parseOptionalNumber(
    options.maxModelMultiplierCap as string | number | undefined,
  );

  validatePositiveNumberOption('defaultModelMultiplier', defaultModelMultiplier);
  validatePositiveNumberOption('maxModelMultiplierCap', maxModelMultiplierCap);

  return {
    modelAliases,
    allowedModels,
    disallowedModels,
    maxAiCredits,
    modelMultipliers,
    defaultModelMultiplier,
    maxModelMultiplierCap,
  };
}

function validateRunLimits(options: ValidatorOptions): RunLimitsResult {
  const maxRuns = parseOptionalNumber(options.maxRuns as string | number | undefined);
  const maxPermissionDenied = parseOptionalNumber(
    options.maxPermissionDenied as string | number | undefined,
  );
  const maxCacheMisses = parseOptionalNumber(options.maxCacheMisses as string | number | undefined);

  validatePositiveIntegerOption('maxRuns', maxRuns);
  validatePositiveIntegerOption('maxPermissionDenied', maxPermissionDenied);
  validatePositiveIntegerOption('maxCacheMisses', maxCacheMisses);

  return {
    maxRuns,
    maxPermissionDenied,
    maxCacheMisses,
  };
}

/**
 * Validates log-level, model-multiplier, and resource-limit options.
 *
 * Covers the following option groups:
 *  - `--log-level` / `logLevel`
 *  - `--anthropic-cache-tail-ttl`
 *  - `--max-ai-credits`, `apiProxy.defaultModelMultiplier`, `--max-model-multiplier`, `--max-model-multiplier-cap`
 *  - `--max-runs`, `--max-permission-denied`, `--max-cache-misses`
 *  - `--memory-limit`, `--pids-limit`, `--agent-image`, `--build-local`
 *
 * Calls `process.exit(1)` on any validation failure so the caller always
 * receives a fully-validated result.
 */
export function validateLogAndLimits(options: ValidatorOptions): LogAndLimitsResult {
  // --- Log level -----------------------------------------------------------

  const logLevel = options.logLevel as LogLevel;
  if (!['debug', 'info', 'warn', 'error'].includes(logLevel)) {
    exitValidationError(`Invalid log level: ${logLevel}`);
  }

  // Validate --anthropic-cache-tail-ttl if provided
  validateAnthropicCacheTailTtl(options.anthropicCacheTailTtl as string | undefined);

  // --- Model multipliers ---------------------------------------------------
  const modelMultiplierOptions = validateModelMultiplierOptions(options);
  const runLimits = validateRunLimits(options);

  logger.setLevel(logLevel);

  // --- Resource limits -----------------------------------------------------

  // Validate memory limit
  const memoryLimit = options.memoryLimit === undefined ? undefined : parseMemoryLimit(options.memoryLimit as string);
  if (memoryLimit?.error) {
    logger.error(memoryLimit.error);
    process.exit(1);
  }

  // Validate pids limit
  const pidsLimit = parsePidsLimit(options.pidsLimit as string);
  if (pidsLimit.error) {
    logger.error(pidsLimit.error);
    process.exit(1);
  }

  // Validate agent image option
  const agentImageResult = processAgentImageOption(
    options.agentImage as string | undefined,
    options.buildLocal as boolean,
  );
  if (agentImageResult.error) {
    logger.error(agentImageResult.error);
    process.exit(1);
  }
  if (agentImageResult.infoMessage) {
    logger.info(agentImageResult.infoMessage);
  }

  return {
    logLevel,
    ...modelMultiplierOptions,
    ...runLimits,
    memoryLimit: memoryLimit?.value,
    pidsLimit: pidsLimit.value,
    agentImage: agentImageResult.agentImage,
  };
}

/** @internal Exposed only for unit tests — not part of the public API. */
// ts-prune-ignore-next
export const logAndLimitsTestHelpers = {
  validateModelMultiplierOptions,
  validateRunLimits,
};
