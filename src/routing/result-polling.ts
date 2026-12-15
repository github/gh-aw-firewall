import * as path from 'path';
import type { ModelRoutingBootstrapState } from '../types';
import { readPrivateRoutingJson } from './private-files';

export const ROUTING_SELECTION_TIMEOUT_MS = 90_000;
export const ROUTING_SUBAGENTS_WAIT_TIMEOUT_MS = 45_000;
const MAX_RESULT_BYTES = 16_384;
const POLL_INTERVAL_MS = 100;

export class RoutingFailureExitError extends Error {
  readonly exitCode = 78;

  constructor(message: string) {
    super(message);
    this.name = 'RoutingFailureExitError';
  }
}

export interface RoutingFailureRecord {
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

export function readRoutingResultFile(filename: string): RoutingResultRead {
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

export function isFailureRecord(value: unknown): value is RoutingFailureRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return record.schema === 'awf-routing-failure/v1' &&
    typeof record.code === 'string' &&
    typeof record.detail === 'string' &&
    typeof record.retryable === 'boolean';
}

const SELECTION_SOURCES = new Set(['router', 'fallback']);
const FALLBACK_TIERS = new Set(['standard', 'premium', 'unclassified', 'lightweight', 'none']);

export function isSelectionRecord(value: unknown): boolean {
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
