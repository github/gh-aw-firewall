import * as fs from 'fs';
import * as path from 'path';
import { TextDecoder } from 'util';
import type { WrapperConfig, ModelRoutingBootstrapState } from '../types';
import { getRealUserHome, getSafeHostGid, getSafeHostUid } from '../host-identity';
import { resolveAgentHome } from '../agent-home';
import { isDigestPinnedImageReference } from '../image-reference';
import { resolveRuntimeImageFor } from '../image-resolver';
import { runtimeUsesComposeAgent } from '../container-runtime';
import { findDockerSocketExposingMount } from '../enclave/mount-policy';
import { applyHostPathPrefixToVolumes } from '../services/host-path-prefix';
import { buildSystemMounts } from '../services/agent-volumes/system-mounts';
import { buildContainerWorkDirMounts } from '../services/agent-volumes/workspace-mounts';
import { etcAllowlist, HOME_TOOL_SUBDIRS } from '../config/mount-policy';
import { resolveCloudHypervisorToolCacheSource } from '../cloud-hypervisor/exports';
import { resolveRunnerToolCachePath } from '../runner-tool-cache';

// Import the proxy-owned validators through their declaration file so the host and
// proxy keep one contract for staged routing inputs.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const routingContract = require('../../containers/api-proxy/routing-contract') as typeof import('../../containers/api-proxy/routing-contract');
const { MAX_SUBAGENTS_FILE_BYTES, validateConversation, validateSubagents } = routingContract;

export const ROUTING_CONTAINER_INPUT_DIR = '/run/awf-routing/input';
export const ROUTING_CONTAINER_OUTPUT_DIR = '/run/awf-routing/output';
export const ROUTING_CONTAINER_CONVERSATION_FILE = `${ROUTING_CONTAINER_INPUT_DIR}/conversation.json`;
export const ROUTING_CONTAINER_ADAPTIVE_FILE = `${ROUTING_CONTAINER_INPUT_DIR}/adaptive-summary.json`;
export const ROUTING_CONTAINER_SUBAGENTS_FILE = `${ROUTING_CONTAINER_INPUT_DIR}/subagents.json`;
export const ROUTING_SELECTION_TIMEOUT_MS = 90_000;
export const ROUTING_SUBAGENTS_WAIT_TIMEOUT_MS = 45_000;
const MAX_CONVERSATION_BYTES = 1_048_576;
const MAX_RESULT_BYTES = 16_384;
// The proxy enforces the 16 KiB summary bound; the host only refuses to stage anything larger than this.
const MAX_ADAPTIVE_SUMMARY_BYTES = 32_768;
const POLL_INTERVAL_MS = 100;

export class RoutingFailureExitError extends Error {
  readonly exitCode = 78;

  constructor(message: string) {
    super(message);
    this.name = 'RoutingFailureExitError';
  }
}

interface RoutingFailureRecord {
  schema: 'awf-routing-failure/v1';
  code: string;
  detail: string;
  retryable: boolean;
}

type RoutingResultRead =
  | { found: false }
  | { found: true; value: unknown };

function toRoutingFailureExit(message: string): RoutingFailureExitError {
  return new RoutingFailureExitError(message);
}

function routingRootForWorkDir(workDir: string, home = getRealUserHome()): string {
  return path.join(home, `.awf-routing-${path.basename(workDir)}`);
}

function parseMountSource(volume: string): string | undefined {
  const source = volume.split(':', 1)[0];
  return source && path.isAbsolute(source) ? source : undefined;
}

export function normalizeForOverlap(candidate: string): string {
  const missing: string[] = [];
  let current = path.resolve(candidate);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    missing.unshift(path.basename(current));
    current = parent;
  }
  const resolved = fs.realpathSync.native(current);
  return path.resolve(resolved, ...missing);
}

export function pathsOverlap(left: string, right: string): boolean {
  // Only a leading `..` component leaves the base; a name such as `..logs` stays inside it.
  const inside = (relative: string) => relative !== '..' && !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative);
  return inside(path.relative(left, right)) || inside(path.relative(right, left));
}

function overlapsAgentVisiblePath(config: WrapperConfig, root: string): boolean {
  const resolvedRoot = normalizeForOverlap(root);
  const translatedRootMount = applyHostPathPrefixToVolumes(
    [`${root}:/awf-routing-private:ro`],
    config.dockerHostPathPrefix,
  )[0];
  const daemonRoot = normalizeForOverlap(parseMountSource(translatedRootMount) ?? root);
  const home = resolveAgentHome(config);
  const workspaceDir = process.env.GITHUB_WORKSPACE || process.cwd();
  const composeAgent = runtimeUsesComposeAgent(config.containerRuntime);
  let toolCache: string | undefined;
  if (composeAgent) {
    // The tool cache can also be copied into the chroot home instead of bind-mounted on NFS.
    toolCache = resolveRunnerToolCachePath(config, home);
  } else if (config.containerRuntime === 'cloud-hypervisor') {
    toolCache = resolveCloudHypervisorToolCacheSource(process.env, config.cloudHypervisor?.mountPolicy);
  }
  const composeMounts = composeAgent ? [
    ...buildSystemMounts(workspaceDir, config.chrootBinariesSourcePath),
    ...buildContainerWorkDirMounts({ config, workspaceDir, effectiveHome: home }),
  ] : [];
  const visibleSources = [
    config.workDir,
    `${config.workDir}-chroot-home`,
    workspaceDir,
    '/tmp',
    // Mounted into every agent: the home tool directories, gh-aw's runner temp tree,
    // and (for compose runtimes) read-only system directories and /etc allowlist entries.
    ...HOME_TOOL_SUBDIRS.map((subdir) => path.join(home, subdir)),
    ...(composeAgent ? etcAllowlist() : []),
    ...(toolCache ? [toolCache] : []),
    ...(process.env.RUNNER_TEMP ? [path.join(process.env.RUNNER_TEMP, 'gh-aw')] : []),
    ...(config.sessionStateDir ? [config.sessionStateDir] : []),
    ...[...composeMounts, ...(config.volumeMounts ?? [])]
      .map(parseMountSource).filter((value): value is string => value !== undefined),
  ];

  for (const visible of visibleSources) {
    const resolvedVisible = normalizeForOverlap(visible);
    const translatedVisibleMount = applyHostPathPrefixToVolumes(
      [`${visible}:/awf-visible:ro`],
      config.dockerHostPathPrefix,
    )[0];
    const daemonVisible = normalizeForOverlap(parseMountSource(translatedVisibleMount) ?? visible);
    if (pathsOverlap(resolvedRoot, resolvedVisible) || pathsOverlap(daemonRoot, daemonVisible)) return true;
  }
  return false;
}

function assertRoutingRootDoesNotOverlapAgentMounts(config: WrapperConfig, root: string): void {
  if (overlapsAgentVisiblePath(config, root)) {
    throw new Error('Model routing private state overlaps an agent-visible path');
  }
}

type PrivateRoutingJsonRead =
  | { status: 'present'; value: unknown; rawBytes: Buffer }
  | { status: 'missing' | 'open-error' | 'not-regular' | 'oversized' | 'short-read' | 'invalid-json' }
  | { status: 'read-error'; error: unknown };

function readPrivateRoutingJson(
  filename: string,
  maxBytes: number,
  policy: 'stat-sized' | 'detect-growth',
): PrivateRoutingJsonRead {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      filename,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'open-error' };
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) return { status: 'not-regular' };
    if (stat.size > maxBytes) return { status: 'oversized' };

    const detectGrowth = policy === 'detect-growth';
    const buffer = Buffer.alloc(detectGrowth ? maxBytes + 1 : stat.size);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (detectGrowth && length > maxBytes) return { status: 'oversized' };
    // The zero-filled tail of a short stat-sized result could never parse as JSON.
    if (!detectGrowth && length !== buffer.length) return { status: 'short-read' };

    const bytes = detectGrowth ? buffer.subarray(0, length) : buffer;
    try {
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      return { status: 'present', value, rawBytes: bytes };
    } catch {
      return { status: 'invalid-json' };
    }
  } catch (error) {
    return { status: 'read-error', error };
  } finally {
    fs.closeSync(descriptor);
  }
}

type StagedAdaptiveSummary =
  | { status: 'present'; summary: unknown }
  | { status: 'missing' }
  | { status: 'invalid' };

/**
 * Read gh-aw's evidence summary once, before the agent starts. Whether the summary is usable is
 * the proxy's decision; the host records only whether it found a parsable file.
 */
function readAdaptiveSummary(source: string): StagedAdaptiveSummary {
  const read = readPrivateRoutingJson(source, MAX_ADAPTIVE_SUMMARY_BYTES, 'detect-growth');
  if (read.status === 'present') return { status: 'present', summary: read.value };
  return { status: read.status === 'missing' ? 'missing' : 'invalid' };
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

/**
 * Rejects a Cloud Hypervisor guest export that would make the private routing
 * conversation or result files visible to the guest. Runs against the resolved
 * export sources before any microVM is created.
 */
export function assertRoutingStateNotExportedToGuest(
  config: WrapperConfig,
  directoryExports: readonly { readonly tag: string; readonly source: string }[],
): void {
  const state = config.modelRoutingBootstrap;
  if (!state) return;
  const resolvedRoot = normalizeForOverlap(state.root);
  for (const entry of directoryExports) {
    if (pathsOverlap(resolvedRoot, normalizeForOverlap(entry.source))) {
      throw new Error(`Model routing private state overlaps guest export "${entry.tag}"`);
    }
  }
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

function readValidatedPrivateRoutingJson<T>(
  source: string,
  maxBytes: number,
  label: string,
  validate: (value: unknown) => T,
): { value: T; rawBytes: Buffer } {
  const read = readPrivateRoutingJson(source, maxBytes, 'stat-sized');
  switch (read.status) {
    case 'missing':
    case 'open-error':
    case 'short-read':
      throw new Error(`The ${label} is unavailable`);
    case 'not-regular':
      throw new Error(`The ${label} must be a regular file`);
    case 'oversized':
      throw new Error(`The ${label} exceeds ${maxBytes} bytes`);
    case 'read-error':
      throw read.error;
    case 'present':
      try {
        return { value: validate(read.value), rawBytes: read.rawBytes };
      } catch {
        break;
      }
    case 'invalid-json':
      break;
  }
  throw new Error(`The ${label} is invalid`);
}

function readPrivateConversation(source: string): unknown {
  return readValidatedPrivateRoutingJson(source, MAX_CONVERSATION_BYTES, 'routing conversation', validateConversation).value;
}

function readPrivateSubagents(source: string): { value: Record<string, { provider: 'copilot' | 'openai' | 'anthropic'; conversation: unknown }>; rawBytes: Buffer } {
  return readValidatedPrivateRoutingJson(source, MAX_SUBAGENTS_FILE_BYTES, 'routing sub-agents file', validateSubagents);
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function chownToSafeIdentity(target: string): void {
  const uid = Number.parseInt(getSafeHostUid(), 10);
  const gid = Number.parseInt(getSafeHostGid(), 10);
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) return;
  try {
    fs.chownSync(target, uid, gid);
  } catch {
    // Ownership repair is best-effort for non-root local runs. The proxy uses
    // the same safe identity, so directories created by that user already work.
  }
}

function writeBytesNoFollow(filename: string, content: string | Buffer): void {
  const descriptor = fs.openSync(
    filename,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    if (typeof content === 'string') {
      fs.writeFileSync(descriptor, content, 'utf8');
    } else {
      fs.writeFileSync(descriptor, content);
    }
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function writeJsonNoFollow(filename: string, value: unknown): void {
  writeBytesNoFollow(filename, `${JSON.stringify(value)}\n`);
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
  assertRoutingRootDoesNotOverlapAgentMounts(config, root);
  const adaptiveSummaryFile = config.modelRouting.adaptiveSummaryFile;
  if (adaptiveSummaryFile !== undefined && overlapsAgentVisiblePath(config, adaptiveSummaryFile)) {
    throw new Error('apiProxy.routing.adaptiveSummaryFile must not be in an agent-visible path');
  }
  if (subagentsFile !== undefined && overlapsAgentVisiblePath(config, subagentsFile)) {
    throw new Error('apiProxy.routing.subagentsFile must not be in an agent-visible path');
  }

  const conversation = hasMainTask
    ? readPrivateConversation(config.modelRouting.task!.conversationFile)
    : undefined;
  const subagents = subagentsFile === undefined ? undefined : readPrivateSubagents(subagentsFile);
  const inputDir = path.join(root, 'input');
  const outputDir = path.join(root, 'output');
  fs.rmSync(root, { recursive: true, force: true });
  ensurePrivateDir(root);
  ensurePrivateDir(inputDir);
  ensurePrivateDir(outputDir);
  for (const dir of [root, inputDir, outputDir]) chownToSafeIdentity(dir);

  const inputFile = conversation === undefined ? undefined : path.join(inputDir, 'conversation.json');
  const adaptiveInputFile = adaptiveSummaryFile === undefined ? undefined : path.join(inputDir, 'adaptive-summary.json');
  const subagentsInputFile = subagents === undefined ? undefined : path.join(inputDir, 'subagents.json');
  try {
    if (inputFile !== undefined) {
      writeJsonNoFollow(inputFile, conversation);
      chownToSafeIdentity(inputFile);
    }
    if (adaptiveInputFile !== undefined) {
      writeJsonNoFollow(adaptiveInputFile, readAdaptiveSummary(adaptiveSummaryFile!));
      chownToSafeIdentity(adaptiveInputFile);
    }
    if (subagentsInputFile !== undefined) {
      // Stage the exact validated bytes so a 1 MiB file never grows past the proxy cap.
      writeBytesNoFollow(subagentsInputFile, subagents!.rawBytes);
      chownToSafeIdentity(subagentsInputFile);
    }
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }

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

function readRoutingResultFile(filename: string): RoutingResultRead {
  const read = readPrivateRoutingJson(filename, MAX_RESULT_BYTES, 'stat-sized');
  if (read.status === 'missing') return { found: false };
  if (read.status === 'open-error') {
    throw toRoutingFailureExit('Model routing result could not be read');
  }
  if (read.status !== 'present') {
    throw toRoutingFailureExit('Model routing result is invalid');
  }
  return { found: true, value: read.value };
}

function isFailureRecord(value: unknown): value is RoutingFailureRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schema === 'awf-routing-failure/v1' &&
    typeof record.code === 'string' &&
    typeof record.detail === 'string' &&
    typeof record.retryable === 'boolean';
}

const SELECTION_SOURCES = new Set(['router', 'fallback']);
const FALLBACK_TIERS = new Set(['standard', 'premium', 'unclassified', 'lightweight', 'none']);

function isSelectionRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const choice = record.choice as Record<string, unknown> | undefined;
  const sourceValid = record.selection_source === undefined ||
    (typeof record.selection_source === 'string' && SELECTION_SOURCES.has(record.selection_source));
  const reasonValid = record.fallback_reason === undefined ||
    record.fallback_reason === null ||
    typeof record.fallback_reason === 'string';
  const tierValid = record.fallback_tier === undefined ||
    record.fallback_tier === null ||
    (typeof record.fallback_tier === 'string' && FALLBACK_TIERS.has(record.fallback_tier));
  return record.schema === 'awf-routing-selection/v1' &&
    record.engine === 'copilot' &&
    typeof record.provider === 'string' &&
    ['copilot', 'openai', 'anthropic'].includes(record.provider) &&
    typeof record.wire_model === 'string' &&
    !!choice && typeof choice === 'object' &&
    typeof choice.id === 'string' &&
    typeof choice.model === 'string' &&
    sourceValid && reasonValid && tierValid;
}

function checkRoutingFailure(outputDir: string, filename: 'failure.json' | 'runtime-failure.json'): void {
  const failure = readRoutingResultFile(path.join(outputDir, filename));
  if (!failure.found) return;
  if (!isFailureRecord(failure.value)) {
    const kind = filename === 'runtime-failure.json' ? 'runtime failure' : 'failure';
    throw toRoutingFailureExit(`Model routing ${kind} result is invalid`);
  }
  const { code, detail } = failure.value;
  throw toRoutingFailureExit(`Model routing failed (${code}): ${detail}`);
}

function isSubagentsReadyRecord(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schema === 'awf-routing-subagents-ready/v1' &&
    (record.status === 'ready' || record.status === 'degraded');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForRoutingSelection(
  state: ModelRoutingBootstrapState | undefined,
  timeoutMs = ROUTING_SELECTION_TIMEOUT_MS,
  subagentsTimeoutMs = ROUTING_SUBAGENTS_WAIT_TIMEOUT_MS,
): Promise<void> {
  if (!state) return;
  const needsMain = state.inputFile !== undefined;
  const needsSubagents = state.subagentsInputFile !== undefined;
  const startedAt = Date.now();

  if (needsMain) {
    const mainDeadline = startedAt + timeoutMs;
    for (;;) {
      checkRoutingFailure(state.outputDir, 'failure.json');
      const selection = readRoutingResultFile(path.join(state.outputDir, 'selection.json'));
      if (selection.found) {
        if (!isSelectionRecord(selection.value)) throw toRoutingFailureExit('Model routing selection result is invalid');
        break;
      }
      if (Date.now() >= mainDeadline) {
        throw toRoutingFailureExit('Model routing selection timed out');
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }

  if (needsSubagents) {
    const subagentsDeadline = startedAt + Math.min(timeoutMs, subagentsTimeoutMs);
    for (;;) {
      const ready = readPrivateRoutingJson(path.join(state.outputDir, 'subagents-ready.json'), MAX_RESULT_BYTES, 'stat-sized');
      if (ready.status === 'present' && isSubagentsReadyRecord(ready.value)) {
        return;
      }
      if (ready.status !== 'missing') {
        // Sub-agent startup classification degrades non-fatally; never fail the job on a corrupt readiness signal.
        return;
      }
      if (Date.now() >= subagentsDeadline) {
        return;
      }
      await sleep(POLL_INTERVAL_MS);
    }
  }
}

export function verifyRoutingCompletion(state: ModelRoutingBootstrapState | undefined): void {
  if (!state || state.inputFile === undefined) return;
  checkRoutingFailure(state.outputDir, 'failure.json');
  checkRoutingFailure(state.outputDir, 'runtime-failure.json');
  const selection = readRoutingResultFile(path.join(state.outputDir, 'selection.json'));
  if (!selection.found || !isSelectionRecord(selection.value)) {
    throw toRoutingFailureExit('Model routing selection result is invalid');
  }
  const complete = readRoutingResultFile(path.join(state.outputDir, 'complete.json'));
  if (!complete.found || !complete.value || typeof complete.value !== 'object' || Array.isArray(complete.value) ||
      (complete.value as Record<string, unknown>).schema !== 'awf-routing-complete/v1') {
    throw toRoutingFailureExit('Model routing completion result is invalid');
  }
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
