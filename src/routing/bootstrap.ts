import * as fs from 'fs';
import * as path from 'path';
import type { WrapperConfig, ModelRoutingBootstrapState } from '../types';
import { getRealUserHome } from '../host-identity';
import { resolveAgentHome } from '../agent-home';
import { isDigestPinnedImageReference } from '../image-reference';
import { resolveRuntimeImageFor } from '../image-resolver';
import { runtimeUsesComposeAgent } from '../container-runtime';
import { findDockerSocketExposingMount } from '../enclave/mount-policy';
import { assertRoutingPathsPrivate, normalizeForOverlap, pathsOverlap } from './mount-overlap';
import { readPrivateConversation, stagePrivateRoutingFiles } from './private-files';
import { isFailureRecord, isSelectionRecord, readRoutingResultFile } from './result-polling';

export { assertRoutingStateNotExportedToGuest, normalizeForOverlap, pathsOverlap } from './mount-overlap';
export {
  ROUTING_SELECTION_TIMEOUT_MS,
  ROUTING_SUBAGENTS_WAIT_TIMEOUT_MS,
  RoutingFailureExitError,
  verifyRoutingCompletion,
  waitForRoutingSelection,
} from './result-polling';

export const ROUTING_CONTAINER_INPUT_DIR = '/run/awf-routing/input';
export const ROUTING_CONTAINER_OUTPUT_DIR = '/run/awf-routing/output';
export const ROUTING_CONTAINER_CONVERSATION_FILE = `${ROUTING_CONTAINER_INPUT_DIR}/conversation.json`;
export const ROUTING_CONTAINER_ADAPTIVE_FILE = `${ROUTING_CONTAINER_INPUT_DIR}/adaptive-summary.json`;
export const ROUTING_CONTAINER_SUBAGENTS_FILE = `${ROUTING_CONTAINER_INPUT_DIR}/subagents.json`;

function routingRootForWorkDir(workDir: string, home = getRealUserHome()): string {
  return path.join(home, `.awf-routing-${path.basename(workDir)}`);
}

/**
 * Primary-agent model routing backend capability contract (github/gh-aw-firewall#10335).
 *
 * Routing state stays on the host: the API proxy and private router run as
 * Compose infrastructure on the `awf-routing` bridge, and the workload reaches
 * only the API proxy. Docker's default runc agent and the Cloud Hypervisor
 * microVM reuse that host path. Every other runtime (NVX, sbx, gVisor, other
 * OCI runtimes) is rejected before any workload starts until its path is
 * validated.
 */
export const MODEL_ROUTING_BACKEND_PARITY_URL = 'https://github.com/github/gh-aw-firewall/issues/10335';

function assertRoutingRuntimeSupported(config: WrapperConfig): void {
  const runtime = config.containerRuntime?.trim() || 'runc';
  if (runtime === 'runc' && runtimeUsesComposeAgent(config.containerRuntime)) return;
  if (config.containerRuntime === 'cloud-hypervisor') return;
  throw new Error(
    `Model routing is not supported with the "${runtime}" container runtime; ` +
    'primary-agent model routing supports the default runc Docker runtime and cloud-hypervisor. ' +
    `See ${MODEL_ROUTING_BACKEND_PARITY_URL}`,
  );
}

function assertRoutingHostSupported(config: WrapperConfig): void {
  if (process.platform !== 'linux') {
    throw new Error('Model routing requires a Linux host');
  }
  if (!config.enableApiProxy) {
    throw new Error('Model routing requires apiProxy.enabled');
  }
  if (config.keepContainers) {
    throw new Error('Model routing is not supported with --keep-containers');
  }
  if (config.enableDind || config.dind?.preStageDirs || config.dind?.stageEngineBinary) {
    throw new Error('Model routing is not supported with Docker-in-Docker');
  }
  if (config.dockerHostPathPrefix) {
    throw new Error('Model routing is not supported with split runner/Docker filesystems');
  }
  assertRoutingRuntimeSupported(config);
  const exposingMount = findDockerSocketExposingMount(config);
  if (exposingMount) {
    throw new Error('Model routing is not supported when the agent can access the Docker socket');
  }
  // --build-local builds containers/router from the same checkout as this CLI, so only pulled images need a pin.
  if (config.buildLocal) return;
  const routerImage = resolveRuntimeImageFor(config, 'router');
  if (!isDigestPinnedImageReference(routerImage)) {
    throw new Error('Model routing requires container.images.router to be pinned by digest');
  }
}

export function stageRoutingConversation(config: WrapperConfig): ModelRoutingBootstrapState | undefined {
  if (config.experimentalModelRouting !== true || !config.modelRouting) return undefined;

  const hasMainTask = config.modelRouting.task !== undefined;
  const subagentsFile = config.modelRouting.subagentsFile;
  if (!hasMainTask && subagentsFile === undefined) {
    throw new Error('apiProxy.routing requires task or subagentsFile');
  }

  assertRoutingHostSupported(config);
  const root = routingRootForWorkDir(config.workDir, resolveAgentHome(config));
  assertRoutingPathsPrivate(config, root);
  const { inputDir, outputDir, inputFile, adaptiveInputFile, subagentsInputFile } =
    stagePrivateRoutingFiles(root, config.modelRouting);

  const state: ModelRoutingBootstrapState = Object.freeze({
    root,
    inputDir,
    outputDir,
    containerOutputDir: ROUTING_CONTAINER_OUTPUT_DIR,
    ...(inputFile === undefined ? {} : {
      inputFile,
      containerInputFile: ROUTING_CONTAINER_CONVERSATION_FILE,
    }),
    ...(adaptiveInputFile === undefined ? {} : {
      adaptiveInputFile,
      containerAdaptiveInputFile: ROUTING_CONTAINER_ADAPTIVE_FILE,
    }),
    ...(subagentsInputFile === undefined ? {} : {
      subagentsInputFile,
      containerSubagentsInputFile: ROUTING_CONTAINER_SUBAGENTS_FILE,
    }),
  });
  config.modelRoutingBootstrap = state;
  config.modelRouting = {
    ...config.modelRouting,
    ...(hasMainTask ? { task: { conversationFile: ROUTING_CONTAINER_CONVERSATION_FILE } } : {}),
    ...(subagentsFile === undefined ? {} : { subagentsFile: ROUTING_CONTAINER_SUBAGENTS_FILE }),
  };
  return state;
}

export function cleanupRoutingState(config: WrapperConfig): void {
  if (!config.keepContainers && config.modelRoutingBootstrap) {
    fs.rmSync(config.modelRoutingBootstrap.root, { recursive: true, force: true });
  }
}

/** @internal Exposed for focused unit tests. */
// ts-prune-ignore-next
export const routingBootstrapTestHelpers = {
  readPrivateConversation,
  readRoutingResultFile,
  routingRootForWorkDir,
  isSelectionRecord,
  isFailureRecord,
  pathsOverlap,
  normalizeForOverlap,
};
