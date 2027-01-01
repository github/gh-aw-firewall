import { WrapperConfig, LogLevel, UpstreamProxyConfig } from '../types';
import type { ParsedCliOptions } from './parsed-cli-options';
import { resolveApiCredentials } from './resolve-credentials';
import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import { resolveBrowserRunnerImage } from '../image-resolver';
import { resolveSteeringBudget } from '../parsers/rate-limit-parsers';
import { logger } from '../logger';
import { resolveAgentHome } from '../agent-home';
import { buildCloudHypervisorConfig } from './build-config-cloud-hypervisor';
import { buildNvxConfig } from './build-config-nvx';

/**
 * Resolves the effective `legacySecurity` value from CLI options.
 *
 * Sources (in priority order):
 * 1. `--legacy-security` boolean flag (preferred)
 * 2. `--security-mode compat` (deprecated, maps to legacySecurity=true)
 */
function resolveLegacySecurity(options: ParsedCliOptions): boolean | undefined {
  // Preferred new flag takes precedence
  const legacySecurity = options.legacySecurity;
  if (legacySecurity !== undefined) {
    return legacySecurity || undefined;
  }

  // Handle deprecated --security-mode flag (only if --legacy-security not specified)
  const securityMode = options.securityMode;
  if (securityMode === 'compat') {
    logger.warn(
      '⚠️  --security-mode compat is deprecated. Use --legacy-security instead.',
    );
    return true;
  }
  if (securityMode === 'strict') {
    logger.warn(
      '⚠️  --security-mode is deprecated. Strict security is the default; remove the flag.',
    );
    return undefined;
  }

  return undefined;
}

/**
 * Resolves `--steering-budget` and its `--enable-token-steering` alias.
 * Calls `process.exit(1)` when the two are set to different values.
 */
function resolveSteeringBudgetOrExit(options: ParsedCliOptions): boolean {
  const result = resolveSteeringBudget(options);
  if (!result.valid) {
    logger.error(`❌ ${result.error}`);
    process.exit(1);
  }
  return result.value;
}

/**
 * Inputs required to assemble a {@link WrapperConfig}.
 *
 * All fields must already be parsed and validated by the caller.
 */
interface BuildConfigInputs {
  options: ParsedCliOptions;
  agentCommand: string;
  logLevel: LogLevel;
  allowedDomains: string[];
  sensitiveAllowedDomains?: string[];
  blockedDomains: string[];
  localhostDetected: boolean;
  additionalEnv: Record<string, string>;
  volumeMounts: string[] | undefined;
  upstreamProxy: UpstreamProxyConfig | undefined;
  dnsServers: string[];
  dnsServersExplicit?: boolean;
  dnsOverHttps: string | undefined;
  networkSubnet?: string;
  allowedUrls: string[] | undefined;
  memoryLimit: string | undefined;
  pidsLimit: number | undefined;
  agentImage: string | undefined;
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
  resolvedCopilotApiTarget: string | undefined;
  resolvedCopilotApiBasePath: string | undefined;
  dockerHostPathPrefix: string | undefined;
}

/**
 * Assembles a {@link WrapperConfig} from pre-parsed and pre-validated inputs.
 *
 * This function performs no validation — callers must validate before calling.
 * The supplied environment defaults to the host environment for CLI callers.
 */
export function buildConfig(
  inputs: BuildConfigInputs,
  env: NodeJS.ProcessEnv = process.env,
): WrapperConfig {
  const { options } = inputs;
  const chrootIdentity = buildChrootIdentity(options);
  const environment = buildEnvironmentAndVolumeConfig(inputs, env, chrootIdentity);
  const dind = buildDindConfig(options);
  const cloudHypervisor = buildCloudHypervisorConfig(options);
  const nvx = buildNvxConfig(options);
  const apiProxy = buildApiProxyConfig(inputs, env);

  return {
    agentCommand: inputs.agentCommand,
    logLevel: inputs.logLevel,
    keepContainers: options.keepContainers,
    tty: options.tty || false,
    buildLocal: options.buildLocal,
    skipPull: options.skipPull,
    images: options.images,
    agentImage: inputs.agentImage,
    imageRegistry: options.imageRegistry,
    imageTag: options.imageTag,
    memoryLimit: inputs.memoryLimit,
    pidsLimit: inputs.pidsLimit,
    awfDockerHost: options.dockerHost,
    dockerHostPathPrefix: inputs.dockerHostPathPrefix,
    containerRuntime: options.containerRuntime,
    runnerTopology: options.runnerTopology,
    sysrootImage: options.sysrootImage,
    chrootBinariesSourcePath: options.chrootBinariesSourcePath,
    ...(options.chrootRuntimeHome === undefined ? {} : { chrootRuntimeHome: options.chrootRuntimeHome }),
    chrootIdentity,
    dind,
    cloudHypervisor,
    enclaveDebugPublic: options.enclaveDebugPublic,
    nvx,
    ...environment,
    ...buildNetworkConfig(inputs),
    ...buildModelRoutingConfig(inputs),
    ...buildTokenObservabilityConfig(options, env),
    ...apiProxy,
    enclaves: normalizeEnclavesConfig(
      options.enclaves,
      {
        primaryRuntime: options.containerRuntime,
        imageManifest: options.images !== undefined,
        defaultBrowserImage: () => resolveBrowserRunnerImage({
          images: options.images,
          imageRegistry: options.imageRegistry,
          imageTag: options.imageTag,
        }),
      },
    ),
  };
}

function buildNetworkConfig(inputs: BuildConfigInputs) {
  const { options, allowedDomains, sensitiveAllowedDomains = [], blockedDomains } = inputs;
  return {
    allowedDomains,
    sensitiveAllowedDomains: sensitiveAllowedDomains.length > 0 ? sensitiveAllowedDomains : undefined,
    blockedDomains: blockedDomains.length > 0 ? blockedDomains : undefined,
    dnsServers: inputs.dnsServers,
    dnsServersExplicit: inputs.dnsServersExplicit,
    dnsOverHttps: inputs.dnsOverHttps,
    enableHostAccess: options.enableHostAccess,
    networkIsolation: options.networkIsolation,
    networkSubnet: inputs.networkSubnet,
    verifySbxEgress: options.verifySbxEgress,
    topologyAttach: options.topologyAttach,
    localhostDetected: inputs.localhostDetected,
    allowHostPorts: options.allowHostPorts,
    allowHostServicePorts: options.allowHostServicePorts,
    sslBump: options.sslBump,
    enableDind: options.enableDind,
    enableDlp: options.enableDlp,
    legacySecurity: resolveLegacySecurity(options),
    allowedUrls: inputs.allowedUrls,
    upstreamProxy: inputs.upstreamProxy,
  } satisfies Partial<WrapperConfig>;
}

function buildEnvironmentAndVolumeConfig(
  inputs: BuildConfigInputs,
  env: NodeJS.ProcessEnv,
  chrootIdentity: WrapperConfig['chrootIdentity'],
) {
  const { options, additionalEnv } = inputs;
  const homeDir = options.home === undefined ? undefined : resolveAgentHome({
    homeDir: options.home,
    containerRuntime: options.containerRuntime,
    runnerTopology: options.runnerTopology,
    chrootIdentity,
  }, env);
  return {
    workDir: options.workDir,
    homeDir,
    additionalEnv: Object.keys(additionalEnv).length > 0 ? additionalEnv : undefined,
    envAll: options.envAll,
    excludeEnv:
      options.excludeEnv && options.excludeEnv.length > 0
        ? options.excludeEnv
        : undefined,
    envFile: options.envFile,
    volumeMounts: inputs.volumeMounts,
    inputDirs: options.inputDir,
    ...(options.privateHostSocketDir?.length ? { privateHostSocketDirs: options.privateHostSocketDir } : {}),
    filesystemAllowWrite: options.filesystemAllowWrite,
    containerWorkDir: options.containerWorkdir,
    proxyLogsDir: options.proxyLogsDir,
    auditDir: options.auditDir || env.AWF_AUDIT_DIR,
    sessionStateDir: options.sessionStateDir || env.AWF_SESSION_STATE_DIR,
    commandOutputCaptureDir: options.captureCommandOutput,
    commandOutputCaptureMaxBytes: options.captureCommandOutputMaxBytes === undefined
      ? undefined
      : Number(options.captureCommandOutputMaxBytes),
    runnerToolCachePath: options.runnerToolCachePath,
    diagnosticLogs: options.diagnosticLogs || false,
  } satisfies Partial<WrapperConfig>;
}

function buildModelRoutingConfig(inputs: BuildConfigInputs) {
  const { options } = inputs;
  return {
    modelFallback: options.modelFallback,
    fallbackModels: options.fallbackModels,
    experimentalModelRouting: options.experimentalModelRouting,
    modelRouting: options.modelRouting,
    requestedModel: options.requestedModel,
    modelAliases: inputs.modelAliases,
    allowedModels: inputs.allowedModels,
    disallowedModels: inputs.disallowedModels,
    maxAiCredits: inputs.maxAiCredits,
    defaultAiCreditsPricing: options.defaultAiCreditsPricing,
    modelPricingCatalog: options.modelPricingCatalog,
    modelCatalogue: options.modelCatalogue,
    modelMultipliers: inputs.modelMultipliers,
    defaultModelMultiplier: inputs.defaultModelMultiplier,
    maxModelMultiplierCap: inputs.maxModelMultiplierCap,
    maxRuns: inputs.maxRuns,
    maxPermissionDenied: inputs.maxPermissionDenied,
    maxCacheMisses: inputs.maxCacheMisses,
    enableTokenSteering: resolveSteeringBudgetOrExit(options),
    ...(options.timeoutSteeringDeadlineMs !== undefined && {
      timeoutSteeringDeadlineMs: options.timeoutSteeringDeadlineMs,
    }),
  } satisfies Partial<WrapperConfig>;
}

function buildTokenObservabilityConfig(options: ParsedCliOptions, env: NodeJS.ProcessEnv) {
  const envCaptureMode = env.AWF_CAPTURE_BLOCKED_LLM_REQUESTS?.trim();
  const isValidEnvCaptureMode =
    envCaptureMode === 'summary' || envCaptureMode === 'redacted' || envCaptureMode === 'full';

  if (options.captureBlockedRequests === undefined && envCaptureMode) {
    logger.warn(
      isValidEnvCaptureMode
        ? 'Ignoring AWF_CAPTURE_BLOCKED_LLM_REQUESTS because blocked-request capture now requires explicit --capture-blocked-requests opt-in.'
        : 'Ignoring invalid AWF_CAPTURE_BLOCKED_LLM_REQUESTS value. Valid values are: summary, redacted, full.',
    );
  }

  return {
    debugTokens:
      options.debugTokens ?? (env.AWF_DEBUG_TOKENS === '1' ? true : undefined),
    tokenLogDir:
      options.tokenLogDir ?? (env.AWF_TOKEN_LOG_DIR?.trim() || undefined),
    captureBlockedRequests: options.captureBlockedRequests,
    maxCapturedBytes:
      options.maxCapturedBytes ??
      (env.AWF_MAX_BLOCKED_CAPTURE_BYTES
        ? Number(env.AWF_MAX_BLOCKED_CAPTURE_BYTES)
        : undefined),
  } satisfies Partial<WrapperConfig>;
}

function buildApiProxyConfig(inputs: BuildConfigInputs, env: NodeJS.ProcessEnv) {
  const { options } = inputs;
  return {
    enableApiProxy: options.enableApiProxy,
    apiProxyCaCert: options.apiProxyCaCert,
    copilotTokenBroker: options.copilotTokenBroker,
    anthropicAutoCache: options.anthropicAutoCache,
    anthropicCacheTailTtl: options.anthropicCacheTailTtl,
    claudeHostedWeb: options.claudeHostedWeb,
    codexHostedWeb: options.codexHostedWeb,
    geminiHostedWeb: options.geminiHostedWeb,
    apiProxyProviders: options.apiProxyProviders,
    ...resolveApiCredentials(options, {
      resolvedCopilotApiTarget: inputs.resolvedCopilotApiTarget,
      resolvedCopilotApiBasePath: inputs.resolvedCopilotApiBasePath,
      additionalEnv: inputs.additionalEnv,
      envFile: options.envFile,
    }, env),
    copilotByokExtraHeaders: options.copilotByokExtraHeaders,
    copilotByokExtraBodyFields: options.copilotByokExtraBodyFields,
    copilotByokSessionId: options.copilotByokSessionId,
    difcProxyHost: options.difcProxyHost,
    difcProxyCaCert: options.difcProxyCaCert,
    maxGithubApiPointsRest: options.maxGithubApiPointsRest === undefined
      ? undefined
      : Number(options.maxGithubApiPointsRest),
    maxGithubApiPointsGraphql: options.maxGithubApiPointsGraphql === undefined
      ? undefined
      : Number(options.maxGithubApiPointsGraphql),
    maxNumToolCalls: options.maxNumToolCalls === undefined
      ? undefined
      : Number(options.maxNumToolCalls),
  } satisfies Partial<WrapperConfig>;
}

function buildChrootIdentity(
  options: ParsedCliOptions
): WrapperConfig['chrootIdentity'] {
  const uid = parseOptionalIntegerOption(options.chrootIdentityUid);
  const gid = parseOptionalIntegerOption(options.chrootIdentityGid);

  if (
    options.chrootIdentityHome === undefined
    && options.chrootIdentityUser === undefined
    && uid === undefined
    && gid === undefined
  ) {
    return undefined;
  }

  return {
    home: options.chrootIdentityHome,
    user: options.chrootIdentityUser,
    uid,
    gid,
  };
}

function buildDindConfig(options: ParsedCliOptions): WrapperConfig['dind'] {
  const stageEngineBinary = (
    options.dindStageEngineBinaryPath !== undefined
    || options.dindStageEngineBinaryTargetPath !== undefined
  )
    ? {
      path: options.dindStageEngineBinaryPath,
      targetPath: options.dindStageEngineBinaryTargetPath,
    }
    : undefined;

  if (
    options.dindPreStageDirs === undefined
    && options.dindWorkDir === undefined
    && options.dindStagingImage === undefined
    && stageEngineBinary === undefined
  ) {
    return undefined;
  }

  return {
    preStageDirs: options.dindPreStageDirs,
    workDir: options.dindWorkDir,
    stagingImage: options.dindStagingImage,
    stageEngineBinary,
  };
}

function parseOptionalIntegerOption(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}
