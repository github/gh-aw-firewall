import * as fs from 'fs';
import * as path from 'path';
import type { EventEmitter } from 'events';
import type { EnclaveStartupProgress } from '../../../src/enclave/startup-progress';

export const root = path.resolve(__dirname, '../../..');
export const harnessPath = path.join(root, 'scripts/ci/cloud-hypervisor-enclave-live-smoke.js');
export const workflowPath = path.join(root, '.github/workflows/test-cloud-hypervisor-enclaves.yml');
export const implementationSource = (...modules: string[]) => modules.map(name =>
  fs.readFileSync(path.join(__dirname, '../enclave-smoke', `${name}.js`), 'utf8')).join('\n');
export type StartupChild = { exitCode: number | null; signalCode: string | null };
export type VmResidue = {
  namespaces: string[];
  processes: Array<{ pid: string; startTime: string }>;
  cgroups: Array<{ name: string; device: number; inode: number }>;
};
export type PrimaryProgress = {
  schemaVersion: number; ownerPid: number; stage: string; state: string;
  bootAttempt: number; runId: string | null; guestIp?: string;
};
export const harness = require(harnessPath) as {
  readPrimaryVmProgress(file: string, child: StartupChild & { pid: number }): PrimaryProgress | undefined;
  verifyPrimaryVmIdentity(
    progress: PrimaryProgress, child: StartupChild & { pid: number }, observed: VmResidue,
  ): Promise<string>;
  waitForPrimaryVmReadiness(
    child: StartupChild, deadline: number, diagnostics: { startupErrorFile: string },
    dependencies?: {
      readProgress?: () => PrimaryProgress | undefined;
      capture?: (deadline?: number) => VmResidue;
      verify?: () => Promise<string>;
      now?: () => number;
      sleep?: (ms: number) => Promise<void>;
      onReady?: (address: string) => void;
    },
  ): Promise<VmResidue>;
  startupDiagnostic(child: StartupChild | undefined, reason: string, stage: string, file: string, startupErrorFile?: string): {
    schemaVersion: number;
    phase: string;
    stage: string;
    reason: string;
    category: string;
    exitCode: number | null;
    signal: string | null;
    logInspection: string;
    enclaveStartup?: EnclaveStartupProgress;
  };
  startupEvidence(child: StartupChild | undefined, reason: string, stage: string, file: string, startupErrorFile?: string): {
    schemaVersion: number;
    record: { final: string; size: string | null; source: string; cachedPolls: number; cachedSize: string | null };
    stderr: { inspection: string; size: string | null; attempts: number };
    awfExit: Record<string, unknown> | null;
    awfExitMarkers: number;
    elapsed: string | null;
  };
  startupSnapshot(
    child: StartupChild | undefined, reason: string, stage: string, profile: string, file: string,
    startupErrorFile?: string,
  ): {
    stage: string; profile: string;
    diagnostic: { stage: string; reason: string; category: string; exitCode: number | null; signal: string | null };
    evidence: { stderr: { inspection: string; size: string | null; attempts: number } };
  };
  waitForHostGatewayReadiness(child: StartupChild, deadline: number, diagnostics: {
    stage: string; stderrFile: string; startupErrorFile: string;
  }): Promise<void>;
  waitForBroker(child: StartupChild, container: string, deadline: number, diagnostics: {
    stage: string; stderrFile: string; startupErrorFile?: string;
  }): Promise<void>;
  failedSpawns: WeakSet<StartupChild>;
  removePrivateAwfLogs(stdoutFile: string, stderrFile: string, startupErrorFiles?: string[]): void;
  stopAwf(child: EventEmitter & { kill(signal: string): void }, graceMs: number, terminateMs: number): Promise<void>;
  reportFailure(error: unknown, stage?: string): void;
  trackAwfChild<T extends EventEmitter & { pid?: number }>(child: T): T;
  RELEASE_ASSETS: string[];
  assertReleaseAssets(required: string[], published: string[]): void;
  assertUnifiedProfiles(artifacts: unknown, primary: unknown, enclave: unknown, sbom: unknown): void;
  assertProfileTools(response: unknown, profile: string, requestId?: number): Record<string, boolean>;
  assertProfileInitialize(response: unknown, requestId: number): Record<string, boolean>;
  captureContainerLogs(profile?: string): string[];
  assertNoSentinelLeak(directories: string[], logs: string[], sentinel: string): void;
  assertExpectedToolResult(response: unknown, requestId: number, expected: unknown, label: string): void;
  assertNoSuccessfulResult(response: unknown): void;
  killAwfForRecovery(
    child: EventEmitter & StartupChild & { kill(signal: string): boolean }, timeoutMs?: number,
  ): Promise<void>;
  withCrashRecoveryCleanup<T>(
    context: { check?: Record<string, unknown>; checks?: Array<Record<string, unknown>> },
    action: () => Promise<T>, cleanups: Array<{ phase: string; action: () => unknown }>,
    onCleanupFailure: () => void,
  ): Promise<T>;
  readRecoveredInvocation(directory: string, file: string): {
    after: Record<string, unknown>; records: Array<{ file: string; record: Record<string, unknown> }>;
  };
  readCrashRecoveryBaseline<T extends { runId: string; invocationId: string }>(
    directory: string, active: { file: string; record: T }, ownerPid: number,
  ): { record: T; inventory: Record<string, unknown>; baseline: Record<string, boolean> };
  assertNoVmResidue(expectedPrimary?: {
    namespaces: string[];
    processes: Array<{ pid: string; startTime: string }>;
    cgroups: Array<{ name: string; device: number; inode: number }>;
  }, observed?: {
    namespaces: string[];
    processes: Array<{ pid: string; startTime: string }>;
    cgroups: Array<{ name: string; device: number; inode: number }>;
  }): void;
  assertRecoveredInvocation(
    before: {
      runId: string;
      invocationId: string;
      directory: string;
      directoryIdentity: unknown;
      ancestors: unknown;
      mount: unknown;
      snapshot: unknown;
      storage: {
        directory: string;
        parentIdentity: unknown;
        ancestors: unknown;
        directoryIdentity: unknown;
        mountedIdentity: unknown;
        mounts: unknown;
      };
    },
    after: {
      runId: string;
      invocationId: string;
      state: string;
      directory: string;
      directoryIdentity: unknown;
      ancestors: unknown;
      mount: unknown;
      snapshot: unknown;
      storage: {
        directory: string;
        parentIdentity: unknown;
        ancestors: unknown;
        directoryIdentity: unknown;
        mountedIdentity: unknown;
        mounts: unknown;
      };
    },
    records: Array<{ record: { runId: string; invocationId: string } }>,
  ): Record<string, boolean>;
  buildAgentGuestProbe(): { expected: Record<string, unknown>; schema: unknown; prompt: string };
  buildAgentEnospcProbe(): { expected: Record<string, unknown>; schema: unknown; prompt: string };
  buildConstantObjectSchema(expected: Record<string, unknown>): unknown;
  buildEnospcProbeScript(maxStorageMib?: number): string;
  buildOomProbeScript(): string;
  buildScriptGuestProbe(): { expected: Record<string, unknown>; schema: unknown };
  parsePublicToolResult(response: unknown, requestId: number): { status: string; result?: unknown };
  assertCanonicalToolError(response: unknown, requestId: number): void;
  acceptanceCheck<T>(
    context: { check?: Record<string, unknown>; checks?: Array<Record<string, unknown>>;
      observeAdmission?: () => unknown; admissionEvidence?: unknown }, step: string, phase: string,
    action: () => T | Promise<T>,
  ): Promise<T>;
  observeInvocationRecords(
    records: Array<{ file: string; record: Record<string, unknown> }>, existing: Set<string>, ownerPid: number,
  ): { counts: Record<string, string>; record?: unknown };
  resourceRecords(directory: string, inventory?: Record<string, unknown>): Array<{ file: string; record: unknown }>;
  resourceDiscoveryEvidence(
    directory: string, ownerPid: number, inventory: Record<string, unknown>,
  ): Record<string, unknown>;
  waitForInvocationRecord(
    directory: string, existing: Set<string>, ownerPid: number, timeoutMs: number,
    dependencies: { now: () => number; sleep: (ms: number) => Promise<void>;
      read: () => Array<{ file: string; record: Record<string, unknown> }> },
  ): Promise<unknown>;
  waitForInvocationOutcome(
    directory: string, identity: { runId: string; entryId: string; invocationId: string },
    expected: string, timeoutMs: number,
    dependencies: { now: () => number; sleep: (ms: number) => Promise<void>; read: () => string },
  ): Promise<void>;
  requestMcp(
    endpoint: string,
    apiKey: string,
    requestId: number,
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<unknown>;
};
