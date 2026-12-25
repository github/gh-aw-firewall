import { createHash } from 'crypto';
import {
  CampaignManifest,
  CampaignSample,
  RecoveryEvidence,
  RecoverySample,
  RESOURCE_PROFILE_LIMITS,
  RunEvidence,
  SampleArtifact,
} from '../nvx-benchmark-campaign';
import type { Thresholds } from '../nvx-promotion-evaluator';
import {
  type AssertionEvidence,
  type LifecycleEvidence,
  type RecoveryMeasurement,
  readNvxGuestToolchain,
  requireFinite,
  requireOrderedLifecycle,
} from './evidence-io';
import type { ProcessMetrics } from './process-metrics';
import { parseTokenUsage } from './token-usage';

export interface AdapterInput {
  manifestPath: string;
  sampleId: string;
  attempt: number;
  command: string[];
  cwd: string;
  outputPath: string;
  lifecyclePath: string;
  assertionsPath: string;
  residuePath: string;
  tokenUsagePath?: string;
  tokenTrackerAuditPath?: string;
  toolchainPath?: string;
  workflowRunId: string;
  jobId: string;
  workflowAttemptId: string;
  runnerImage: string;
  rerunOf?: string;
  rerunReason?: string;
}

export interface RecoveryAdapterInput {
  manifestPath: string;
  sampleId: string;
  attempt: number;
  command: string[];
  cwd: string;
  outputPath: string;
  measurementPath: string;
  toolchainPath?: string;
  workflowRunId: string;
  jobId: string;
  workflowAttemptId: string;
  runnerImage: string;
  rerunOf?: string;
  rerunReason?: string;
}

const MIB = 1024 * 1024;

export function stableAttemptId(sampleId: string, attempt: number): string {
  if (!Number.isInteger(attempt) || attempt < 1) throw new Error('attempt must be a positive integer');
  return createHash('sha256').update(`${sampleId}\0${attempt}`).digest('hex').slice(0, 24);
}

export function buildMeasuredArtifact(
  manifest: CampaignManifest,
  sample: CampaignSample,
  input: Omit<AdapterInput, 'manifestPath' | 'sampleId' | 'command' | 'cwd' | 'outputPath'>,
  lifecycle: LifecycleEvidence,
  assertionEvidence: AssertionEvidence,
  residue: string[],
  metrics: ProcessMetrics,
  exitCode: number,
  thresholds: Thresholds,
): SampleArtifact {
  if (manifest.dryRun) {
    throw new Error('the matched-runtime adapter rejects synthetic dry-run manifests');
  }
  requireOrderedLifecycle(lifecycle);
  const expectedCachePreparation = sample.cache === 'cold' ? 'cold-cache-flushed' : 'warm-cache-primed';
  if (lifecycle.cachePreparation !== expectedCachePreparation) {
    throw new Error('measured cache preparation does not match the sample cache state');
  }
  if (!Array.isArray(residue) || residue.some((item) => typeof item !== 'string')) {
    throw new Error('residue evidence must be a string array');
  }
  if (!assertionEvidence || typeof assertionEvidence.assertions !== 'object') {
    throw new Error('missing assertion evidence');
  }
  for (const assertion of thresholds.zeroTolerance) {
    if (typeof assertionEvidence.assertions[assertion] !== 'boolean') {
      throw new Error(`missing zero-tolerance assertion ${assertion}`);
    }
  }
  const assertionFailures = Object.entries(assertionEvidence.assertions)
    .filter(([, passed]) => !passed)
    .map(([name]) => name);
  if (assertionEvidence.resourceLimitsEnforced !== true) {
    assertionFailures.push('resourceLimitsEnforced');
  }
  const success = exitCode === 0 && assertionFailures.length === 0 && residue.length === 0;
  const tokens = parseTokenUsage(input.tokenUsagePath, input.tokenTrackerAuditPath, sample.workload, success);
  const failureCategory = assertionEvidence.failureCategory;
  if (!failureCategory || (success && failureCategory !== 'success') || (!success && failureCategory === 'success')) {
    throw new Error('measured success and failure category are inconsistent');
  }
  const provenance = structuredClone(manifest.provenance);
  if (sample.runtime === 'nvx') {
    if (!input.toolchainPath) throw new Error('missing NVX guest toolchain provenance');
    provenance.nvxGuestToolchain = readNvxGuestToolchain(input.toolchainPath);
  } else if (input.toolchainPath) {
    throw new Error('Cloud Hypervisor sample unexpectedly included NVX guest toolchain provenance');
  }
  const hasGuestTools =
    lifecycle.guestTools &&
    typeof lifecycle.guestTools.node === 'string' &&
    lifecycle.guestTools.node !== '' &&
    typeof lifecycle.guestTools.curl === 'string' &&
    lifecycle.guestTools.curl !== '';
  if (success && !hasGuestTools) {
    throw new Error('missing measured guest tool versions');
  }
  if (hasGuestTools) provenance.observedGuestTools = lifecycle.guestTools;
  const result: RunEvidence = {
    ...sample,
    campaignId: manifest.campaignId,
    attemptId: stableAttemptId(sample.sampleId, input.attempt),
    workflowRunId: input.workflowRunId,
    jobId: input.jobId,
    workflowAttemptId: input.workflowAttemptId,
    success,
    failureCategory,
    artifactPreflightMs: lifecycle.artifactPreflightCompletedMs - lifecycle.artifactPreflightStartedMs,
    startupMs: lifecycle.runtimeReadyMs - lifecycle.artifactPreflightCompletedMs,
    firstWorkloadMs: lifecycle.firstWorkloadMs - lifecycle.runtimeReadyMs,
    endToEndMs: lifecycle.workloadCompletedMs - lifecycle.artifactPreflightStartedMs,
    cleanupMs: lifecycle.cleanupCompletedMs - lifecycle.workloadCompletedMs,
    peakMemoryMiB: requireFinite(metrics.peakMemoryMiB, 'peakMemoryMiB', success),
    scratchMiB: requireFinite(lifecycle.scratchBytes, 'scratchBytes') / MIB,
    hostDiskMiB: requireFinite(lifecycle.hostDiskBytes, 'hostDiskBytes') / MIB,
    peakPids: requireFinite(metrics.peakPids, 'peakPids', success),
    cpuSeconds: requireFinite(lifecycle.cpuUsageMicros, 'cpuUsageMicros', success) / 1_000_000,
    ...tokens,
    assertionFailures,
    residue,
    assertions: assertionEvidence.assertions,
    cachePreparation: lifecycle.cachePreparation,
    resourceLimits: { ...RESOURCE_PROFILE_LIMITS[sample.resourceProfile] },
    resourceLimitsEnforced: assertionEvidence.resourceLimitsEnforced,
    sourceCommit: manifest.sourceCommit,
    runnerClass: manifest.runnerClass,
    runnerImage: input.runnerImage,
    guestImage: manifest.guestImage,
    versions: { ...manifest.versions },
    provenance,
    evidenceKind: 'measured',
    ...(input.rerunOf === undefined
      ? {}
      : {
          rerunOf: input.rerunOf,
          rerunReason: input.rerunReason,
        }),
  };
  return { kind: 'run', result };
}

export function buildMeasuredRecoveryArtifact(
  manifest: CampaignManifest,
  sample: RecoverySample,
  input: Pick<
    RecoveryAdapterInput,
    'attempt' | 'workflowRunId' | 'jobId' | 'workflowAttemptId' | 'runnerImage' | 'toolchainPath' | 'rerunOf' | 'rerunReason'
  >,
  measurement: RecoveryMeasurement,
  thresholds: Thresholds,
): SampleArtifact {
  if (manifest.dryRun) {
    throw new Error('the matched-runtime adapter rejects synthetic dry-run manifests');
  }
  requireFinite(measurement.durationMs, 'recovery durationMs', true);
  if (
    typeof measurement.success !== 'boolean' ||
    !measurement.failureCategory ||
    !Array.isArray(measurement.assertionFailures) ||
    !Array.isArray(measurement.residue) ||
    measurement.residue.some((item) => typeof item !== 'string')
  ) {
    throw new Error('measured recovery evidence is incomplete');
  }
  if (!measurement.assertions || typeof measurement.assertions !== 'object') {
    throw new Error('measured recovery assertions are missing');
  }
  const required = [
    ...thresholds.zeroTolerance,
    'processTreeGone',
    'mountsRestored',
    'namespacesRestored',
    'cgroupsRestored',
    'runDirectoryRemoved',
    'scratchRemoved',
    'snapshotRemoved',
    'cleanupRecordRemoved',
    'kvmAclRestored',
    ...(sample.kind === 'stale-recovery' ? ['identityCheckedCleanup'] : []),
  ];
  for (const assertion of required) {
    if (typeof measurement.assertions[assertion] !== 'boolean') {
      throw new Error(`missing recovery assertion ${assertion}`);
    }
  }
  for (const field of ['readinessConfirmed', 'terminalObserved', 'managerKilledAfterCleanupRecord', 'workloadAfterRecovery'] as const) {
    if (typeof measurement[field] !== 'boolean') {
      throw new Error(`missing recovery evidence ${field}`);
    }
  }
  const failed = Object.entries(measurement.assertions)
    .filter(([, passed]) => !passed)
    .map(([name]) => name);
  for (const name of failed) {
    if (!measurement.assertionFailures.includes(name)) measurement.assertionFailures.push(name);
  }
  const success =
    measurement.success &&
    measurement.assertionFailures.length === 0 &&
    measurement.residue.length === 0 &&
    measurement.readinessConfirmed &&
    measurement.terminalObserved &&
    (sample.kind !== 'stale-recovery' || (measurement.managerKilledAfterCleanupRecord && measurement.workloadAfterRecovery));
  if ((success && measurement.failureCategory !== 'success') || (!success && measurement.failureCategory === 'success')) {
    throw new Error('measured recovery success and failure category are inconsistent');
  }
  const provenance = structuredClone(manifest.provenance);
  if (sample.runtime === 'nvx') {
    if (!input.toolchainPath) throw new Error('missing NVX guest toolchain provenance');
    provenance.nvxGuestToolchain = readNvxGuestToolchain(input.toolchainPath);
  } else if (input.toolchainPath) {
    throw new Error('Cloud Hypervisor recovery unexpectedly included NVX guest toolchain provenance');
  }
  const hasGuestTools =
    measurement.guestTools &&
    typeof measurement.guestTools.node === 'string' &&
    measurement.guestTools.node !== '' &&
    typeof measurement.guestTools.curl === 'string' &&
    measurement.guestTools.curl !== '';
  if (success && !hasGuestTools) throw new Error('missing measured recovery guest tool versions');
  if (hasGuestTools) provenance.observedGuestTools = measurement.guestTools;
  const result: RecoveryEvidence = {
    ...sample,
    campaignId: manifest.campaignId,
    attemptId: stableAttemptId(sample.sampleId, input.attempt),
    workflowRunId: input.workflowRunId,
    jobId: input.jobId,
    workflowAttemptId: input.workflowAttemptId,
    success,
    failureCategory: measurement.failureCategory,
    durationMs: measurement.durationMs,
    assertions: measurement.assertions,
    assertionFailures: measurement.assertionFailures,
    residue: measurement.residue,
    readinessConfirmed: measurement.readinessConfirmed,
    terminalObserved: measurement.terminalObserved,
    managerKilledAfterCleanupRecord: measurement.managerKilledAfterCleanupRecord,
    workloadAfterRecovery: measurement.workloadAfterRecovery,
    sourceCommit: manifest.sourceCommit,
    runnerClass: manifest.runnerClass,
    runnerImage: input.runnerImage,
    guestImage: manifest.guestImage,
    versions: { ...manifest.versions },
    provenance,
    evidenceKind: 'measured',
    ...(input.rerunOf === undefined
      ? {}
      : {
          rerunOf: input.rerunOf,
          rerunReason: input.rerunReason,
        }),
  };
  return { kind: 'recovery', result };
}
