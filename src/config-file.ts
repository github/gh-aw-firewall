import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { validateWithSchema } from './schema-validator';
import { validateTrustedService } from './trusted-service';
import type { RawEnclavesConfig } from './types/enclave-options';
import type {
  CloudHypervisorArtifactDigests,
  CloudHypervisorMountPolicy,
} from './types/runtime-options';
import type { ModelRoutingConfig } from './types/api-proxy-routing-options';
import type { ClaudeHostedWebConfig } from './claude-hosted-web-policy';
import type { CodexHostedWebConfig } from './codex-hosted-web-policy';
import type { GeminiHostedWebConfig } from './gemini-hosted-web-policy';
import type { ModelCatalogueOptions } from './types/rate-limit-options';
import { parseAiCreditSuffix } from './ai-credits';
import { validateDatabricksHost } from './api-proxy-config-validation';

/** @internal Used only by config-file helpers — not part of public API */
// ts-prune-ignore-next
export interface AwfFileConfig {
  $schema?: string;
  experimental?: {
    modelRouting?: boolean;
  };
  network?: {
    allowDomains?: string[];
    blockDomains?: string[];
    dnsServers?: string[];
    subnet?: string;
    upstreamProxy?: string;
    isolation?: boolean;
    verifySbxEgress?: boolean;
    topologyAttach?: string[];
  };
  filesystem?: {
    allowWrite?: string[];
    privateHostSocketDirs?: string[];
  };
  apiProxy?: {
    copilotTokenBroker?: boolean;
    modelCatalogue?: ModelCatalogueOptions;
    enabled?: boolean;
    caCert?: string;
    enableTokenSteering?: boolean;
    steering?: {
      budget?: boolean;
      deadlineMs?: number;
    };
    anthropicAutoCache?: boolean;
    anthropicCacheTailTtl?: string;
    hostedWeb?: {
      claude?: ClaudeHostedWebConfig;
      codex?: CodexHostedWebConfig;
      gemini?: GeminiHostedWebConfig;
    };
    maxAiCredits?: number | string;
    defaultAiCreditsPricing?: {
      input: number;
      output: number;
      cachedInput?: number;
      cacheWrite?: number | null;
      reasoning?: number;
    };
    providers?: Record<string, unknown>;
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
          longContext?: {
            threshold: number;
            input: number;
            output: number;
            cachedInput: number;
            cacheWrite: number | null;
            reasoning: number;
          };
        }>;
      }>;
    };
    modelMultipliers?: Record<string, number>;
    defaultModelMultiplier?: number;
    maxModelMultiplierCap?: number;
    maxTurns?: number;
    /** @deprecated Use maxTurns instead */
    maxRuns?: number;
    maxPermissionDenied?: number;
    maxCacheMisses?: number;
    requestedModel?: string;
    modelFallback?: {
      enabled?: boolean;
      /** @deprecated Accepted as a no-op for backward compatibility; runtime recovery uses coding-tier order. */
      strategy?: 'middle_power';
      excludeEngines?: string[];
    };
    fallbackModels?: string[];
    modelRouter?: {
      providerType?: string;
      baseUrl?: string;
    };
    routing?: ModelRoutingConfig;
    targets?: {
      openai?: { host?: string; basePath?: string; authHeader?: string; authScheme?: string; baseUrlEnv?: string; trustedService?: import('./trusted-service').TrustedService };
      anthropic?: { host?: string; basePath?: string; authHeader?: string; authScheme?: string; trustedService?: import('./trusted-service').TrustedService };
      copilot?: {
        host?: string;
        basePath?: string;
        extraHeaders?: Record<string, string>;
        extraBodyFields?: Record<string, string>;
        sessionId?: string;
      };
      gemini?: { host?: string; basePath?: string };
      vertex?: { host?: string; basePath?: string };
      antigravity?: { host?: string; basePath?: string };
    };
    models?: Record<string, string[]>;
    allowedModels?: string[];
    disallowedModels?: string[];
    logging?: {
      debugTokens?: boolean;
      tokenLogDir?: string;
    };
    diagnostics?: {
      captureBlockedRequests?: boolean | 'summary' | 'redacted' | 'full';
      maxCapturedBytes?: number;
    };
    auth?: {
      type?: string;
      provider?: string;
      oidcAudience?: string;
      azureTenantId?: string;
      azureClientId?: string;
      azureScope?: string;
      azureCloud?: string;
      awsRoleArn?: string;
      awsRegion?: string;
      awsRoleSessionName?: string;
      gcpWorkloadIdentityProvider?: string;
      gcpServiceAccount?: string;
      gcpScope?: string;
      databricksHost?: string;
      databricksClientId?: string;
      anthropicFederationRuleId?: string;
      anthropicOrganizationId?: string;
      anthropicServiceAccountId?: string;
      anthropicWorkspaceId?: string;
      anthropicTokenUrl?: string;
    };
  };
  security?: {
    legacySecurity?: boolean;
    /** @deprecated Use legacySecurity instead */
    securityMode?: 'strict' | 'compat';
    sslBump?: boolean;
    enableDlp?: boolean;
    enableHostAccess?: boolean;
    allowHostPorts?: string[] | string;
    allowHostServicePorts?: string[] | string;
    difcProxy?: {
      host?: string;
      caCert?: string;
    };
  };
  container?: {
    images?: Partial<Record<
      'squid' | 'agent' | 'apiProxy' | 'router' | 'cliProxy' | 'buildTools' | 'dohProxy' |
      'enclaveScript' | 'enclaveAgent' | 'enclaveMcpServer' | 'browserRunner' | 'dindStaging',
      string
    >>;
    memoryLimit?: string;
    pidsLimit?: number;
    agentTimeout?: number;
    enableDind?: boolean;
    workDir?: string;
    containerWorkDir?: string;
    imageRegistry?: string;
    imageTag?: string;
    skipPull?: boolean;
    buildLocal?: boolean;
    agentImage?: string;
    tty?: boolean;
    dockerHost?: string;
    dockerHostPathPrefix?: string;
    containerRuntime?: string;
    runnerToolCachePath?: string;
    mounts?: string[];
  };
  /**
   * Cloud Hypervisor v53.0 preview microVM runtime.
   * Selectable via `container.containerRuntime: "cloud-hypervisor"`, gated
   * behind `previewEnabled`/`--cloud-hypervisor-preview`.
   */
  enclaveDebugPublic?: boolean;
  cloudHypervisor?: {
    previewEnabled?: boolean;
    selfHosted?: boolean;
    mountPolicy?: CloudHypervisorMountPolicy;
    cloudHypervisorBinary?: string;
    kernelPath?: string;
    rootfsPath?: string;
    customRootfsPath?: string;
    customRootfsSha256?: string;
    customRootfsAttestationRepo?: string;
    customRootfsSignerWorkflow?: string;
    supervisorPath?: string;
    artifactManifestPath?: string;
    artifactManifestBundlePath?: string;
    artifactReleaseTag?: string;
    developmentAllowUnattestedArtifacts?: boolean;
    enclaveDebugPublic?: boolean;
    vcpuCount?: number;
    memoryMib?: number;
    scratchMib?: number;
    apiTimeoutMs?: number;
    sha256?: CloudHypervisorArtifactDigests;
  };
  /**
   * NVX preview one-shot microVM runtime.
   * Selectable via `container.containerRuntime: "nvx"`, gated behind
   * `previewEnabled`/`--nvx-preview`. Supported only on Linux x86_64 KVM hosts.
   */
  nvx?: {
    previewEnabled?: boolean;
    mountPolicy?: 'workspace-only' | 'workspace-and-tool-cache';
    layerPath?: string;
    artifactManifestPath?: string;
    artifactManifestBundlePath?: string;
    signerWorkflow?: string;
    openvmmPath?: string;
    kernelPath?: string;
    initramfsPath?: string;
    memoryMib?: number;
    memoryMaxBytes?: number;
    pidsMax?: number;
    scratchBytes?: number;
  };
  chroot?: {
    binariesSourcePath?: string;
    identity?: {
      home?: string;
      user?: string;
      uid?: number;
      gid?: number;
    };
  };
  dind?: {
    preStageDirs?: boolean;
    workDir?: string;
    stagingImage?: string;
    stageEngineBinary?: {
      path?: string;
      targetPath?: string;
    };
  };
  environment?: {
    envFile?: string;
    envAll?: boolean;
    excludeEnv?: string[];
  };
  logging?: {
    logLevel?: 'debug' | 'info' | 'warn' | 'error';
    diagnosticLogs?: boolean;
    auditDir?: string;
    proxyLogsDir?: string;
    sessionStateDir?: string;
  };
  rateLimiting?: {
    enabled?: boolean;
    requestsPerMinute?: number;
    requestsPerHour?: number;
    bytesPerMinute?: number;
    maxGithubApiPointsRest?: number;
    maxGithubApiPointsGraphql?: number;
    maxNumToolCalls?: number;
  };
  platform?: {
    type?: 'github.com' | 'ghes' | 'ghec' | 'ghec-self-hosted';
  };
  runner?: {
    actions?: {
      workspaceAsWorkdir?: boolean;
      runtimeDirectory?: string;
      arcDindChroot?: boolean;
      requireToolCache?: boolean;
    };
    topology?: 'standard' | 'arc-dind';
    sysrootImage?: string;
  };
  /** Unified enclave configuration exposed only through the trusted MCP gateway. */
  enclaves?: RawEnclavesConfig;
}

/**
 * Validate an unknown value against the AWF config schema.
 * Returns an array of human-readable error strings (empty = valid).
 *
 * Uses the published JSON Schema (awf-config-schema.json) via ajv for
 * validation, ensuring the schema is the single source of truth for both
 * external consumers (gh-aw compiler) and internal validation.
 * @internal Exposed only for unit tests — not part of the public API.
 */
// ts-prune-ignore-next
export function validateAwfFileConfig(config: unknown): string[] {
  const normalized = normalizeMaxAiCredits(config);
  if (normalized.error) return [normalized.error];

  const errors = validateWithSchema(normalized.config);
  if (errors.length) return errors;
  const apiProxy = (normalized.config as AwfFileConfig).apiProxy;
  if (apiProxy?.auth?.databricksHost !== undefined) {
    try { validateDatabricksHost(apiProxy.auth.databricksHost); } catch (error) {
      errors.push((error as Error).message);
    }
  }
  const steeringBudget = apiProxy?.steering?.budget;
  if (
    apiProxy?.enableTokenSteering !== undefined &&
    steeringBudget !== undefined &&
    apiProxy.enableTokenSteering !== steeringBudget
  ) {
    errors.push(
      'config.apiProxy.enableTokenSteering is an alias for config.apiProxy.steering.budget and must not be set to a different value',
    );
  }
  const targets = apiProxy?.targets;
  for (const target of [targets?.openai, targets?.anthropic]) {
    if (target?.trustedService) {
      try { validateTrustedService(target.trustedService, target.authHeader); } catch (error) {
        errors.push((error as Error).message);
      }
    }
  }
  return errors;
}

function normalizeMaxAiCredits(config: unknown): { config: unknown; error?: string } {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return { config };
  const record = config as Record<string, unknown>;
  const apiProxy = record.apiProxy;
  if (!apiProxy || typeof apiProxy !== 'object' || Array.isArray(apiProxy)) return { config };

  const apiProxyRecord = apiProxy as Record<string, unknown>;
  const suffix = parseAiCreditSuffix(apiProxyRecord.maxAiCredits);
  if (!suffix.recognized) {
    if (typeof apiProxyRecord.maxAiCredits === 'string') {
      return {
        config,
        error: 'config.apiProxy.maxAiCredits must be a number or positive whole number followed by K or M',
      };
    }
    return { config };
  }
  if ('error' in suffix) {
    return { config, error: `config.apiProxy.maxAiCredits ${suffix.error}` };
  }

  return {
    config: {
      ...record,
      apiProxy: { ...apiProxyRecord, maxAiCredits: suffix.value },
    },
  };
}

const readStdinSync = (): string => fs.readFileSync(process.stdin.fd, 'utf8');

export function loadAwfFileConfig(configPath: string, readStdin: () => string = readStdinSync): AwfFileConfig {
  let rawContent: string;
  let sourceLabel: string;

  if (configPath === '-') {
    rawContent = readStdin();
    sourceLabel = 'stdin';
  } else {
    const resolvedPath = path.resolve(process.cwd(), configPath);
    rawContent = fs.readFileSync(resolvedPath, 'utf8');
    sourceLabel = resolvedPath;
  }

  let parsed: unknown;
  const isJson = configPath.endsWith('.json');
  const isYaml = configPath.endsWith('.yaml') || configPath.endsWith('.yml');
  const isStdin = configPath === '-';

  try {
    if (isJson) {
      parsed = JSON.parse(rawContent);
    } else if (isYaml) {
      parsed = yaml.load(rawContent);
    } else if (isStdin) {
      // stdin intentionally supports both formats; prefer strict JSON parse first.
      try {
        parsed = JSON.parse(rawContent);
      } catch {
        parsed = yaml.load(rawContent);
      }
    } else {
      // For extensionless paths, prefer JSON first (strict) then YAML.
      try {
        parsed = JSON.parse(rawContent);
      } catch {
        parsed = yaml.load(rawContent);
      }
    }
  } catch (error) {
    throw new Error(`Failed to parse AWF config from ${sourceLabel}: ${error instanceof Error ? error.message : String(error)}`);
  }

  return normalizeAndValidateAwfConfig(parsed, sourceLabel);
}

function normalizeAndValidateAwfConfig(parsed: unknown, sourceLabel: string): AwfFileConfig {
  const normalized = normalizeMaxAiCredits(parsed);
  const errors = normalized.error ? [normalized.error] : validateAwfFileConfig(normalized.config);
  if (errors.length > 0) {
    throw new Error(`Invalid AWF config at ${sourceLabel}:\n- ${errors.join('\n- ')}`);
  }

  return normalized.config as AwfFileConfig;
}

export function loadAwfConfig(configPath?: string): AwfFileConfig | undefined {
  if (configPath) return loadAwfFileConfig(configPath);

  const rawContent = process.env.AWF_CONFIG;
  if (!rawContent?.trim()) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawContent);
  } catch {
    throw new Error('Failed to parse AWF config from AWF_CONFIG environment variable: expected valid JSON');
  }

  try {
    return normalizeAndValidateAwfConfig(parsed, 'AWF_CONFIG environment variable');
  } catch {
    // Validation errors can contain user-controlled property names or values.
    throw new Error(
      'Invalid AWF config at AWF_CONFIG environment variable: configuration must match the AWF config schema (docs/awf-config.schema.json)',
    );
  }
}
