import type { AwfFileConfig } from './config-file';

function joinComma(value: string[] | undefined): string | undefined {
  // Empty arrays intentionally map to undefined so they don't override defaults with "".
  if (!value || value.length === 0) return undefined;
  return value.join(',');
}

function joinPorts(value: string[] | string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(',') : value;
}

function toStringIfDefined(value: number | undefined): string | undefined {
  return value !== undefined ? String(value) : undefined;
}

export function mapAwfFileConfigToCliOptions(config: AwfFileConfig): Record<string, unknown> {
  const geminiTargetConfig = config.apiProxy?.targets?.gemini;
  const antigravityTargetConfig = config.apiProxy?.targets?.antigravity;

  return {
    allowDomains: joinComma(config.network?.allowDomains),
    blockDomains: joinComma(config.network?.blockDomains),
    dnsServers: joinComma(config.network?.dnsServers),
    networkSubnet: config.network?.subnet,
    upstreamProxy: config.network?.upstreamProxy,
    networkIsolation: config.network?.isolation,
    verifySbxEgress: config.network?.verifySbxEgress,
    topologyAttach: config.network?.topologyAttach,
    filesystemAllowWrite: config.filesystem?.allowWrite,
    privateHostSocketDir: config.filesystem?.privateHostSocketDirs,

    // apiProxy.enabled is ignored — API proxy is always on (see #6207).
    // We deliberately don't map it to enableApiProxy to avoid triggering
    // CLI deprecation warnings/errors from config-file values.
    apiProxyCaCert: config.apiProxy?.caCert,
    // apiProxy.enableTokenSteering is an alias for apiProxy.steering.budget;
    // conflicting values are rejected by validateAwfFileConfig.
    steeringBudget: config.apiProxy?.steering?.budget ?? config.apiProxy?.enableTokenSteering,
    anthropicAutoCache: config.apiProxy?.anthropicAutoCache,
    anthropicCacheTailTtl: config.apiProxy?.anthropicCacheTailTtl as '5m' | '1h' | undefined,
    claudeHostedWeb: config.apiProxy?.hostedWeb?.claude,
    codexHostedWeb: config.apiProxy?.hostedWeb?.codex,
    geminiHostedWeb: config.apiProxy?.hostedWeb?.gemini,
    maxAiCredits: config.apiProxy?.maxAiCredits === -1 || config.apiProxy?.maxAiCredits === 0
      ? undefined
      : config.apiProxy?.maxAiCredits,
    defaultAiCreditsPricing: config.apiProxy?.defaultAiCreditsPricing,
    apiProxyProviders: config.apiProxy?.providers,
    modelPricingCatalog: config.apiProxy?.modelPricingCatalog,
    modelCatalogue: config.apiProxy?.modelCatalogue,
    modelMultipliers: config.apiProxy?.modelMultipliers,
    defaultModelMultiplier: config.apiProxy?.defaultModelMultiplier,
    maxModelMultiplierCap: config.apiProxy?.maxModelMultiplierCap,
    maxRuns: config.apiProxy?.maxTurns ?? config.apiProxy?.maxRuns,
    maxPermissionDenied: config.apiProxy?.maxPermissionDenied,
    maxCacheMisses: config.apiProxy?.maxCacheMisses,
    requestedModel: config.apiProxy?.requestedModel,
    copilotTokenBroker: config.apiProxy?.copilotTokenBroker,
    modelFallback: config.apiProxy?.modelFallback,
    fallbackModels: config.apiProxy?.fallbackModels,
    experimentalModelRouting: config.experimental?.modelRouting,
    modelRouting: config.apiProxy?.routing,
    copilotProviderType: config.apiProxy?.modelRouter?.providerType,
    copilotProviderBaseUrl: config.apiProxy?.modelRouter?.baseUrl,
    openaiApiTarget: config.apiProxy?.targets?.openai?.host,
    openaiTrustedService: config.apiProxy?.targets?.openai?.trustedService,
    anthropicTrustedService: config.apiProxy?.targets?.anthropic?.trustedService,
    openaiBaseUrlEnv: config.apiProxy?.targets?.openai?.baseUrlEnv,
    openaiApiBasePath: config.apiProxy?.targets?.openai?.basePath,
    openaiApiAuthHeader: config.apiProxy?.targets?.openai?.authHeader,
    openaiApiAuthScheme: config.apiProxy?.targets?.openai?.authScheme,
    anthropicApiTarget: config.apiProxy?.targets?.anthropic?.host,
    anthropicApiBasePath: config.apiProxy?.targets?.anthropic?.basePath,
    anthropicApiAuthHeader: config.apiProxy?.targets?.anthropic?.authHeader,
    anthropicApiAuthScheme: config.apiProxy?.targets?.anthropic?.authScheme,
    copilotApiTarget: config.apiProxy?.targets?.copilot?.host,
    copilotByokExtraHeaders: config.apiProxy?.targets?.copilot?.extraHeaders,
    copilotByokExtraBodyFields: config.apiProxy?.targets?.copilot?.extraBodyFields,
    copilotByokSessionId: config.apiProxy?.targets?.copilot?.sessionId,
    geminiApiTarget: antigravityTargetConfig?.host ?? geminiTargetConfig?.host,
    geminiApiBasePath: antigravityTargetConfig?.basePath ?? geminiTargetConfig?.basePath,
    vertexApiTarget: config.apiProxy?.targets?.vertex?.host,
    vertexApiBasePath: config.apiProxy?.targets?.vertex?.basePath,
    modelAliases: config.apiProxy?.models,
    allowedModels: config.apiProxy?.allowedModels,
    disallowedModels: config.apiProxy?.disallowedModels,
    debugTokens: config.apiProxy?.logging?.debugTokens,
    tokenLogDir: config.apiProxy?.logging?.tokenLogDir,
    captureBlockedRequests: config.apiProxy?.diagnostics?.captureBlockedRequests,
    maxCapturedBytes: config.apiProxy?.diagnostics?.maxCapturedBytes,
    authType: config.apiProxy?.auth?.type,
    authProvider: config.apiProxy?.auth?.provider,
    authOidcAudience: config.apiProxy?.auth?.oidcAudience,
    authAzureTenantId: config.apiProxy?.auth?.azureTenantId,
    authAzureClientId: config.apiProxy?.auth?.azureClientId,
    authAzureScope: config.apiProxy?.auth?.azureScope,
    authAzureCloud: config.apiProxy?.auth?.azureCloud,
    authAwsRoleArn: config.apiProxy?.auth?.awsRoleArn,
    authAwsRegion: config.apiProxy?.auth?.awsRegion,
    authAwsRoleSessionName: config.apiProxy?.auth?.awsRoleSessionName,
    authGcpWorkloadIdentityProvider: config.apiProxy?.auth?.gcpWorkloadIdentityProvider,
    authGcpServiceAccount: config.apiProxy?.auth?.gcpServiceAccount,
    authGcpScope: config.apiProxy?.auth?.gcpScope,
    authDatabricksHost: config.apiProxy?.auth?.databricksHost,
    authDatabricksClientId: config.apiProxy?.auth?.databricksClientId,
    authAnthropicFederationRuleId: config.apiProxy?.auth?.anthropicFederationRuleId,
    authAnthropicOrganizationId: config.apiProxy?.auth?.anthropicOrganizationId,
    authAnthropicServiceAccountId: config.apiProxy?.auth?.anthropicServiceAccountId,
    authAnthropicWorkspaceId: config.apiProxy?.auth?.anthropicWorkspaceId,
    anthropicTokenUrl: config.apiProxy?.auth?.anthropicTokenUrl,

    sslBump: config.security?.sslBump,
    legacySecurity: config.security?.legacySecurity ??
      (config.security?.securityMode === 'compat' ? true : undefined),
    enableDlp: config.security?.enableDlp,
    enableHostAccess: config.security?.enableHostAccess,
    allowHostPorts: joinPorts(config.security?.allowHostPorts),
    allowHostServicePorts: joinPorts(config.security?.allowHostServicePorts),
    difcProxyHost: config.security?.difcProxy?.host,
    difcProxyCaCert: config.security?.difcProxy?.caCert,

    memoryLimit: config.container?.memoryLimit,
    pidsLimit: toStringIfDefined(config.container?.pidsLimit),
    agentTimeout: toStringIfDefined(config.container?.agentTimeout),
    enableDind: config.container?.enableDind,
    workDir: config.container?.workDir,
    containerWorkdir: config.container?.containerWorkDir,
    images: config.container?.images,
    imageRegistry: config.container?.imageRegistry,
    imageTag: config.container?.imageTag,
    skipPull: config.container?.skipPull,
    buildLocal: config.container?.buildLocal,
    agentImage: config.container?.agentImage,
    tty: config.container?.tty,
    dockerHost: config.container?.dockerHost,
    dockerHostPathPrefix: config.container?.dockerHostPathPrefix,
    containerRuntime: config.container?.containerRuntime,
    runnerToolCachePath: config.container?.runnerToolCachePath,
    mount: config.container?.mounts,
    cloudHypervisorPreview: config.cloudHypervisor?.previewEnabled,
    cloudHypervisorEnclaveDebugPublic: config.cloudHypervisor?.enclaveDebugPublic,
    enclaveDebugPublic: config.enclaveDebugPublic,
    cloudHypervisorMountPolicy: config.cloudHypervisor?.mountPolicy,
    cloudHypervisorBinary: config.cloudHypervisor?.cloudHypervisorBinary,
    cloudHypervisorKernel: config.cloudHypervisor?.kernelPath,
    cloudHypervisorRootfs: config.cloudHypervisor?.rootfsPath,
    cloudHypervisorSupervisor: config.cloudHypervisor?.supervisorPath,
    cloudHypervisorArtifactManifest: config.cloudHypervisor?.artifactManifestPath,
    cloudHypervisorArtifactManifestBundle: config.cloudHypervisor?.artifactManifestBundlePath,
    cloudHypervisorArtifactReleaseTag: config.cloudHypervisor?.artifactReleaseTag,
    cloudHypervisorDevelopmentAllowUnattestedArtifacts:
      config.cloudHypervisor?.developmentAllowUnattestedArtifacts,
    cloudHypervisorVcpus: config.cloudHypervisor?.vcpuCount,
    cloudHypervisorMemoryMib: config.cloudHypervisor?.memoryMib,
    cloudHypervisorScratchMib: config.cloudHypervisor?.scratchMib,
    cloudHypervisorApiTimeoutMs: config.cloudHypervisor?.apiTimeoutMs,
    cloudHypervisorBinarySha256: config.cloudHypervisor?.sha256?.cloudHypervisor,
    cloudHypervisorVirtiofsdSha256: config.cloudHypervisor?.sha256?.virtiofsd,
    cloudHypervisorKernelSha256: config.cloudHypervisor?.sha256?.kernel,
    cloudHypervisorRootfsSha256: config.cloudHypervisor?.sha256?.rootfs,
    cloudHypervisorSupervisorSha256: config.cloudHypervisor?.sha256?.supervisor,
    nvxPreview: config.nvx?.previewEnabled,
    nvxMountPolicy: config.nvx?.mountPolicy,
    nvxLayer: config.nvx?.layerPath,
    nvxArtifactManifest: config.nvx?.artifactManifestPath,
    nvxArtifactManifestBundle: config.nvx?.artifactManifestBundlePath,
    nvxSignerWorkflow: config.nvx?.signerWorkflow,
    nvxOpenvmm: config.nvx?.openvmmPath,
    nvxKernel: config.nvx?.kernelPath,
    nvxInitramfs: config.nvx?.initramfsPath,
    nvxMemoryMib: config.nvx?.memoryMib,
    nvxMemoryMaxBytes: config.nvx?.memoryMaxBytes,
    nvxPidsMax: config.nvx?.pidsMax,
    nvxScratchBytes: config.nvx?.scratchBytes,
    chrootBinariesSourcePath: config.chroot?.binariesSourcePath,
    chrootIdentityHome: config.chroot?.identity?.home,
    chrootIdentityUser: config.chroot?.identity?.user,
    chrootIdentityUid: toStringIfDefined(config.chroot?.identity?.uid),
    chrootIdentityGid: toStringIfDefined(config.chroot?.identity?.gid),
    dindPreStageDirs: config.dind?.preStageDirs,
    dindWorkDir: config.dind?.workDir,
    dindStagingImage: config.dind?.stagingImage,
    dindStageEngineBinaryPath: config.dind?.stageEngineBinary?.path,
    dindStageEngineBinaryTargetPath: config.dind?.stageEngineBinary?.targetPath,

    envFile: config.environment?.envFile,
    envAll: config.environment?.envAll,
    excludeEnv: config.environment?.excludeEnv,

    logLevel: config.logging?.logLevel,
    diagnosticLogs: config.logging?.diagnosticLogs,
    auditDir: config.logging?.auditDir,
    proxyLogsDir: config.logging?.proxyLogsDir,
    sessionStateDir: config.logging?.sessionStateDir,

    // CLI has a negated flag (--no-rate-limit). Only explicit false maps to that flag.
    rateLimit: config.rateLimiting?.enabled === false ? false : undefined,
    rateLimitRpm: toStringIfDefined(config.rateLimiting?.requestsPerMinute),
    rateLimitRph: toStringIfDefined(config.rateLimiting?.requestsPerHour),
    rateLimitBytesPm: toStringIfDefined(config.rateLimiting?.bytesPerMinute),
    maxGithubApiPointsRest: config.rateLimiting?.maxGithubApiPointsRest,
    maxGithubApiPointsGraphql: config.rateLimiting?.maxGithubApiPointsGraphql,
    maxNumToolCalls: config.rateLimiting?.maxNumToolCalls,

    platformType: config.platform?.type,

    runnerTopology: config.runner?.topology,
    sysrootImage: config.runner?.sysrootImage,

    // Unified enclaves remain config-only; executor controls are trusted AWF
    // configuration and are never projected onto invocation arguments.
    enclaves: config.enclaves,
  };
}
