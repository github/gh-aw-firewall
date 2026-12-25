import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import type { CampaignManifest, SampleArtifact } from './nvx-benchmark-campaign';
import type { Thresholds } from './nvx-promotion-evaluator';
import {
  type AdapterInput,
  type RecoveryAdapterInput,
  buildMeasuredArtifact,
  buildMeasuredRecoveryArtifact,
  stableAttemptId,
} from './nvx-matched-runtime-adapter/artifact-builders';
import {
  type AssertionEvidence,
  type LifecycleEvidence,
  type RecoveryMeasurement,
  readJson,
} from './nvx-matched-runtime-adapter/evidence-io';
import { readProcessTreeMetrics } from './nvx-matched-runtime-adapter/process-metrics';
import { parseTokenUsage } from './nvx-matched-runtime-adapter/token-usage';

export type { AdapterInput, RecoveryAdapterInput };
export { buildMeasuredArtifact, buildMeasuredRecoveryArtifact };

export async function executeMeasuredSample(input: AdapterInput): Promise<SampleArtifact> {
  if (process.platform !== 'linux' || !fs.existsSync('/proc')) {
    throw new Error('real matched-runtime measurement requires Linux procfs');
  }
  const manifest = readJson<CampaignManifest>(input.manifestPath, 'campaign manifest');
  const sample = manifest.expectedRuns.find((candidate) => candidate.sampleId === input.sampleId);
  if (!sample) throw new Error(`sample ${input.sampleId} is not in the campaign manifest`);
  const thresholds = readJson<Thresholds>(
    path.join(__dirname, '..', '..', 'docs', 'nvx-promotion-thresholds.json'),
    'promotion thresholds',
  );
  if (input.command.length === 0 || input.command.some((part) => part === '')) {
    throw new Error('sample command must be a non-empty argv array');
  }
  const child = spawn(input.command[0], input.command.slice(1), {
    cwd: input.cwd,
    env: {
      ...process.env,
      AWF_BENCHMARK_EVENTS: input.lifecyclePath,
      AWF_BENCHMARK_ASSERTIONS: input.assertionsPath,
      AWF_BENCHMARK_RESIDUE: input.residuePath,
    },
    stdio: 'inherit',
  });
  if (!child.pid) throw new Error('sample command did not start');
  let peakMemoryMiB = 0;
  let peakPids = 0;
  const timer = setInterval(() => {
    const current = readProcessTreeMetrics(child.pid!);
    peakMemoryMiB = Math.max(peakMemoryMiB, current.peakMemoryMiB);
    peakPids = Math.max(peakPids, current.peakPids);
  }, 100);
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (signal) reject(new Error(`sample command terminated by ${signal}`));
      else resolve(code ?? 1);
    });
  }).finally(() => clearInterval(timer));
  const final = readProcessTreeMetrics(child.pid);
  peakMemoryMiB = Math.max(peakMemoryMiB, final.peakMemoryMiB);
  peakPids = Math.max(peakPids, final.peakPids);
  const artifact = buildMeasuredArtifact(
    manifest,
    sample,
    input,
    readJson<LifecycleEvidence>(input.lifecyclePath, 'lifecycle evidence'),
    readJson<AssertionEvidence>(input.assertionsPath, 'assertion evidence'),
    readJson<string[]>(input.residuePath, 'residue evidence'),
    { peakMemoryMiB, peakPids },
    exitCode,
    thresholds,
  );
  fs.mkdirSync(path.dirname(input.outputPath), {
    recursive: true,
    mode: 0o700,
  });
  fs.writeFileSync(input.outputPath, `${JSON.stringify(artifact, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  return artifact;
}

export async function executeMeasuredRecovery(input: RecoveryAdapterInput): Promise<SampleArtifact> {
  const manifest = readJson<CampaignManifest>(input.manifestPath, 'campaign manifest');
  const sample = manifest.expectedRecoveries.find((candidate) => candidate.sampleId === input.sampleId);
  if (!sample) throw new Error(`recovery ${input.sampleId} is not in the campaign manifest`);
  if (input.command.length === 0 || input.command.some((part) => part === '')) {
    throw new Error('recovery command must be a non-empty argv array');
  }
  const result = spawn(input.command[0], input.command.slice(1), {
    cwd: input.cwd,
    env: {
      ...process.env,
      AWF_BENCHMARK_RECOVERY_EVIDENCE: input.measurementPath,
    },
    stdio: 'inherit',
  });
  const exitCode = await new Promise<number>((resolve, reject) => {
    result.once('error', reject);
    result.once('exit', (code, signal) => {
      if (signal) reject(new Error(`recovery command terminated by ${signal}`));
      else resolve(code ?? 1);
    });
  });
  const thresholds = readJson<Thresholds>(
    path.join(__dirname, '..', '..', 'docs', 'nvx-promotion-thresholds.json'),
    'promotion thresholds',
  );
  const measurement = readJson<RecoveryMeasurement>(input.measurementPath, 'recovery measurement');
  if ((exitCode === 0) !== measurement.success) {
    throw new Error('recovery command exit status contradicts measured success');
  }
  const artifact = buildMeasuredRecoveryArtifact(manifest, sample, input, measurement, thresholds);
  fs.mkdirSync(path.dirname(input.outputPath), {
    recursive: true,
    mode: 0o700,
  });
  fs.writeFileSync(input.outputPath, `${JSON.stringify(artifact, null, 2)}\n`, {
    flag: 'wx',
    mode: 0o600,
  });
  return artifact;
}

function main(): void {
  const [kindOrPath, maybePath] = process.argv.slice(2);
  const kind = maybePath ? kindOrPath : 'run';
  const inputPath = maybePath ?? kindOrPath;
  if (!inputPath || (kind !== 'run' && kind !== 'recovery')) {
    throw new Error('usage: nvx-matched-runtime-adapter [run|recovery] <input.json>');
  }
  if (kind === 'recovery') {
    const input = readJson<RecoveryAdapterInput>(inputPath, 'recovery adapter input');
    executeMeasuredRecovery(input)
      .then((artifact) => {
        if (!artifact.result.success) process.exitCode = 1;
      })
      .catch((error) => {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
      });
    return;
  }
  const input = readJson<AdapterInput>(inputPath, 'adapter input');
  executeMeasuredSample(input)
    .then((artifact) => {
      if (!artifact.result.success) process.exitCode = 1;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}

if (require.main === module) main();

/** @internal Exposed for focused evidence contract tests. */
export const matchedRuntimeAdapterTestHelpers = {
  parseTokenUsage,
  stableAttemptId,
};
