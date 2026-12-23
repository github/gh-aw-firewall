import { resolveApiTargetsToAllowedDomains } from '../../api-proxy-config';
import { resolveCopilotApiRouting } from '../../copilot-api-resolver';
import { readEnvFile } from '../../github-env';
import { logger } from '../../logger';
import { resolveOpenAiBaseUrlFromEnv } from '../../openai-base-url-env';
import { parseEnvironmentVariables } from '../../option-parsers';
import { trustedServiceTargets } from '../../trusted-service';
import type { WrapperConfig } from '../../types';

function resolveSecretOpenAiBaseUrl(options: Record<string, unknown>): string | undefined {
  const envVarName = (options.openaiBaseUrlEnv as string | undefined) ?? process.env.OPENAI_BASE_URL_ENV;
  try {
    return resolveOpenAiBaseUrlFromEnv(envVarName)?.url;
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}

function resolveTargetEnv(options: Record<string, unknown>) {
  const additionalEnv = options.additionalEnv as Record<string, string> | undefined;
  const parsedCliEnv = Array.isArray(options.env)
    ? parseEnvironmentVariables(options.env as string[])
    : undefined;
  const cliEnv = parsedCliEnv?.success ? parsedCliEnv.env : {};
  const envFilePath = options.envFile as string | undefined;
  const envFileValues = envFilePath ? readEnvFile(envFilePath) : {};

  // Preflight sees raw --env entries and always falls back to the host, even without --env-all.
  const lookup = (key: 'OPENAI_ENDPOINT_OVERRIDE' | 'FOUNDRY_API_TARGET') =>
    // eslint-disable-next-line security/detect-object-injection -- only the two literal keys above are accepted
    additionalEnv?.[key] ?? cliEnv[key] ?? envFileValues[key] ?? process.env[key];
  return {
    openaiEndpointOverride: lookup('OPENAI_ENDPOINT_OVERRIDE') || undefined,
    foundryApiTarget: lookup('FOUNDRY_API_TARGET'),
  };
}

/** Append public targets in place, keeping secret-derived domains out of logs and audit config. */
export function addApiTargetDomains(options: Record<string, unknown>, allowedDomains: string[]) {
  const {
    copilotApiTarget: resolvedCopilotApiTarget,
    copilotApiBasePath: resolvedCopilotApiBasePath,
  } = resolveCopilotApiRouting(
    { copilotApiTarget: options.copilotApiTarget as string | undefined },
    process.env
  );
  const { openaiEndpointOverride, foundryApiTarget } = resolveTargetEnv(options);
  const secretOpenAiBaseUrl = resolveSecretOpenAiBaseUrl(options);
  const sensitiveAllowedDomains: string[] = [];
  try {
    trustedServiceTargets(options as unknown as WrapperConfig);
  } catch (error) {
    logger.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  resolveApiTargetsToAllowedDomains(
    {
      copilotApiTarget: resolvedCopilotApiTarget,
      openaiBaseUrl: secretOpenAiBaseUrl,
      openaiApiTarget: options.openaiApiTarget as string | undefined,
      anthropicApiTarget: options.anthropicApiTarget as string | undefined,
      geminiApiTarget: options.geminiApiTarget as string | undefined,
      enableApiProxy: options.enableApiProxy !== false,
    },
    allowedDomains,
    { ...process.env, FOUNDRY_API_TARGET: foundryApiTarget },
    logger.debug.bind(logger),
    sensitiveAllowedDomains,
    openaiEndpointOverride,
  );
  return { sensitiveAllowedDomains, resolvedCopilotApiTarget, resolvedCopilotApiBasePath };
}
