import { publishTokenUsageLogPath, resolveTokenLogSubdir } from '../artifact-token-usage';
import { resolveRunnerVisibleHostPath } from '../services/host-path-prefix';
import { preserveAuditArtifacts } from './audit';
import { preserveHostStartupDiagnostic } from './directory-preserve';
import type { PreserveDirectoryOptions } from './directory-preserve';

export type ArtifactContext = {
  workDir: string;
  proxyLogsDir?: string;
  tokenLogDir?: string;
  auditDir?: string;
  sessionStateDir?: string;
  dockerHostPathPrefix?: string;
};

type ArtifactDescriptor = {
  pathSource: 'runner-visible' | 'raw';
  runtimeOption?: 'proxyLogsDir' | 'sessionStateDir';
  directory: Omit<PreserveDirectoryOptions, 'workDir' | 'runtimeDir'>;
  enabled?: (context: ArtifactContext) => boolean;
  beforePreserve?: (context: ArtifactContext) => void;
  afterPreserve?: (directory: string | undefined, context: ArtifactContext) => void;
} | {
  pathSource: 'raw';
  preserve: (context: ArtifactContext) => void;
};

function hasTranslatedProxyLogs({ proxyLogsDir, dockerHostPathPrefix }: ArtifactContext): boolean {
  return !!proxyLogsDir && proxyLogsDir !== resolveRunnerVisibleHostPath(proxyLogsDir, dockerHostPathPrefix);
}

function preserveStartupDiagnostic({ proxyLogsDir }: ArtifactContext): void {
  if (proxyLogsDir) preserveHostStartupDiagnostic(proxyLogsDir);
}

function publishTokenUsage(directory: string | undefined, { tokenLogDir }: ArtifactContext): void {
  const tokenLogSubdir = resolveTokenLogSubdir(tokenLogDir);
  if (directory && tokenLogSubdir !== undefined) {
    publishTokenUsageLogPath(directory, tokenLogSubdir);
  }
}

export const artifactDescriptors: readonly ArtifactDescriptor[] = [
  {
    // Agent logs always originate in the work directory, without a runtime override.
    pathSource: 'raw',
    directory: {
      workSubdir: 'agent-logs',
      destinationBaseName: 'awf-agent-logs',
      availableLabel: 'Agent logs',
      preservedLabel: 'Agent logs',
      permissionErrorMessage: 'Could not fix agent log permissions:',
      preserveErrorMessage: 'Could not preserve agent logs:',
      chmodRuntimeDir: false,
    },
  },
  {
    // Host-written startup evidence stays at the original path when mounts are translated.
    pathSource: 'raw',
    runtimeOption: 'proxyLogsDir',
    enabled: hasTranslatedProxyLogs,
    beforePreserve: preserveStartupDiagnostic,
    directory: {
      runtimeSubdir: 'enclave-startup',
      workSubdir: 'squid-logs/enclave-startup',
      destinationBaseName: 'awf-enclave-startup',
      availableLabel: 'Host enclave startup diagnostics',
      preservedLabel: 'Host enclave startup diagnostics',
      permissionErrorMessage: 'Could not repair enclave startup diagnostic permissions:',
      preserveErrorMessage: 'Could not preserve enclave startup diagnostics:',
      chmodRuntimeDir: false,
    },
  },
  {
    // Session state retains the explicitly configured path, without proxy-log translation.
    pathSource: 'raw',
    runtimeOption: 'sessionStateDir',
    directory: {
      workSubdir: 'agent-session-state',
      destinationBaseName: 'awf-agent-session-state',
      availableLabel: 'Agent session state',
      preservedLabel: 'Agent session state',
      permissionErrorMessage: 'Could not fix session state permissions:',
      preserveErrorMessage: 'Could not preserve agent session state:',
      chmodRuntimeDir: 'recursive',
    },
  },
  {
    // The API proxy writes through a bind mount; token publication must use that same path.
    pathSource: 'runner-visible',
    runtimeOption: 'proxyLogsDir',
    afterPreserve: publishTokenUsage,
    directory: {
      runtimeSubdir: 'api-proxy-logs',
      workSubdir: 'api-proxy-logs',
      destinationBaseName: 'api-proxy-logs',
      availableLabel: 'API proxy logs',
      preservedLabel: 'API proxy logs',
      permissionErrorMessage: 'Could not fix api-proxy log permissions:',
      preserveErrorMessage: 'Could not preserve api-proxy logs:',
      chmodRuntimeDir: false,
    },
  },
  {
    // AWF writes router logs itself (routing/router-log-capture.ts), not through a bind mount.
    pathSource: 'raw',
    runtimeOption: 'proxyLogsDir',
    directory: {
      runtimeSubdir: 'router-logs',
      workSubdir: 'router-logs',
      destinationBaseName: 'router-logs',
      availableLabel: 'Router logs',
      preservedLabel: 'Router logs',
      permissionErrorMessage: 'Could not fix router log permissions:',
      preserveErrorMessage: 'Could not preserve router logs:',
      chmodRuntimeDir: false,
    },
  },
  {
    // The CLI proxy writes through a translated bind mount.
    pathSource: 'runner-visible',
    runtimeOption: 'proxyLogsDir',
    directory: {
      runtimeSubdir: 'cli-proxy-logs',
      workSubdir: 'cli-proxy-logs',
      destinationBaseName: 'cli-proxy-logs',
      availableLabel: 'CLI proxy logs',
      preservedLabel: 'CLI proxy logs',
      permissionErrorMessage: 'Could not fix cli-proxy log permissions:',
      preserveErrorMessage: 'Could not preserve cli-proxy logs:',
      chmodRuntimeDir: 'recursive',
    },
  },
  {
    // Squid uses the translated mount root; runtime chmod must not recurse into private logs.
    pathSource: 'runner-visible',
    runtimeOption: 'proxyLogsDir',
    directory: {
      workSubdir: 'squid-logs',
      destinationBaseName: 'squid-logs',
      availableLabel: 'Squid logs',
      preservedLabel: 'Squid logs',
      permissionErrorMessage: 'Could not fix squid log permissions:',
      preserveErrorMessage: 'Could not preserve squid logs:',
      chmodPreservedDir: true,
      chmodRuntimeDir: 'direct-files',
    },
  },
  {
    // Audit and diagnostic destinations are host paths, including the default-audit fallback.
    pathSource: 'raw',
    preserve: preserveAuditArtifacts,
  },
];
