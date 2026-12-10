import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logger } from '../logger';
import { assertPersistentDebugArtifactsIsolated } from '../enclave/mount-policy';
import { runMainWorkflow } from '../cli-workflow';
import {
  clearAgentRuntimeOutcomeDiscovery,
  createAgentRuntimeOutcomeFinalizer,
} from '../agent-runtime-start';
import { applyConfigFilePrecedence } from './preflight';
import { validateOptions } from './validate-options';
import { withEarlyStartupDiagnostics } from '../logs/early-startup-diagnostics';
import { prepareProtectedCommandOutputCapture } from '../protected-command-output-capture';
import { clearSessionArtifactDiscovery } from '../session-artifact';
import { assembleAgentCommand } from './main-action/agent-command';
import { initializeStartupProgress } from './main-action/startup-progress';
import { setupDockerHost } from './main-action/docker-host-setup';
import { initializeRuntimePreflight, runRuntimePreflight } from './main-action/runtime-preflight';
import { createWorkflowDependencies, registerRuntimeSignalHandlers } from './main-action/external-runtime-wiring';
import { handleFatalExit, handleWorkflowExit, type MainActionLifecycleState } from './main-action/exit-handling';
import { persistConfigAuditArtifact, redactConfigForLogging } from './main-action-audit';
import { buildCleanupFn } from './main-action-cleanup';
import {
  writeStartupFailureDiagnostic,
  emitStartupExitMarker,
  startupElapsedBucket,
  writeIncompleteEnclaveAuditMarker,
} from './main-action-startup-diagnostics';

/**
 * Resolves the Commander option-value source for a given option name.
 * Injected to decouple the action handler from the global program instance,
 * enabling independent unit testing.
 */
type OptionSourceResolver = (optionName: string) => string | undefined;

/**
 * Creates the main `awf` action handler bound to a specific option-source
 * resolver (typically `program.getOptionValueSource.bind(program)`).
 *
 * @param getOptionValueSource - Resolves the Commander source for a flag name
 */
export function createMainAction(getOptionValueSource: OptionSourceResolver) {
  return async function mainAction(args: string[], options: Record<string, unknown>): Promise<void> {
    if (!clearSessionArtifactDiscovery()) {
      logger.warn('Could not clear AWF_SESSION_ARTIFACT in GITHUB_ENV; do not use prior discovery.');
    }
    if (!clearAgentRuntimeOutcomeDiscovery()) {
      logger.warn('Could not clear AWF_AGENT_RUNTIME_INVOCATION_ID in GITHUB_ENV; do not trust prior outcome records.');
    }
    const reflect = options.reflect === true;
    const agentCommand = assembleAgentCommand(args, reflect);

    withEarlyStartupDiagnostics('configuration', () =>
      applyConfigFilePrecedence(options as Record<string, unknown>, getOptionValueSource));

    // Validate all options and assemble the config.
    // Calls process.exit(1) on any validation failure.
    const config = withEarlyStartupDiagnostics('validation', () =>
      validateOptions(options as Record<string, unknown>, agentCommand));
    if (config.workDir === undefined) {
      config.workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-'));
    }
    if (reflect) {
      config.additionalEnv = {
        ...config.additionalEnv,
        AWF_COMMAND_STDOUT_ONLY: '1',
      };
    }

    const state: MainActionLifecycleState = {
      exitCode: 0,
      containersStarted: false,
      agentCommandStarted: false,
      hostIptablesSetup: false,
      cloudHypervisorPrimaryPreflightPassed: false,
      performCleanup: buildCleanupFn(
        config,
        () => state.containersStarted,
        () => state.hostIptablesSetup,
        undefined,
        () => state.runtimeOutcome?.endOwnedSession(),
      ),
      startupExitState: {
        startedAt: Date.now(), lastProgressWrite: 'not-attempted', progressWriteFailures: 0,
      },
      runtimeOutcome: createAgentRuntimeOutcomeFinalizer(config, undefined, { requireOwnership: true }),
    };

    try {
      initializeStartupProgress(config, state);
      await setupDockerHost(config);
      assertPersistentDebugArtifactsIsolated(config);
      state.commandOutputCapture = prepareProtectedCommandOutputCapture(config);
      if (state.commandOutputCapture) {
        config.additionalEnv = {
          ...config.additionalEnv,
          AWF_CAPTURE_COMMAND_OUTPUT: '1',
        };
      }

      // Log config with redacted secrets - remove API keys entirely
      // to prevent sensitive data from flowing to logger (CodeQL sensitive data logging)
      const redactedConfig = redactConfigForLogging(config);
      logger.debug('Configuration:', JSON.stringify(redactedConfig, null, 2));

      logger.info(`Allowed domains: ${config.allowedDomains.join(', ')}`);
      if (config.blockedDomains && config.blockedDomains.length > 0) {
        logger.info(`Blocked domains: ${config.blockedDomains.join(', ')}`);
      }
      logger.debug(`DNS servers: ${(config.dnsServers ?? []).join(', ')}`);

      initializeRuntimePreflight(config, state);

      // Register signal handlers for graceful shutdown
      registerRuntimeSignalHandlers(config, state);

      await runRuntimePreflight(config, state);

      // Persist only after preflight so the audit artifact records the effective
      // runtime when an unsupported Cloud Hypervisor host falls back to Docker.
      persistConfigAuditArtifact(config, redactConfigForLogging(config));

      state.exitCode = await runMainWorkflow(
        config,
        createWorkflowDependencies(config, state),
        {
          logger,
          performCleanup: async () => {
            try {
              await state.performCleanup();
              state.commandOutputCapture?.setTeardown('complete');
            } catch (error) {
              state.commandOutputCapture?.setTeardown('failed');
              throw error;
            }
          },
          commandOutputCapture: state.commandOutputCapture,
          runtimeOutcome: state.runtimeOutcome,
          onHostIptablesSetup: () => {
            state.hostIptablesSetup = true;
          },
          onContainersStarted: () => {
            state.containersStarted = true;
          },
        },
      );

      handleWorkflowExit(config, state);
      return;
    } catch (error) {
      await handleFatalExit(config, state, error);
    }
  };
}

/** @internal Exposed for unit tests. */
// ts-prune-ignore-next
export const testHelpers = {
  redactConfigForLogging,
  persistConfigAuditArtifact,
  writeStartupFailureDiagnostic,
  emitStartupExitMarker,
  startupElapsedBucket,
  writeIncompleteEnclaveAuditMarker,
  buildCleanupFn,
};
