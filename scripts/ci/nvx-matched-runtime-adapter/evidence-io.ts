import { createHash } from 'crypto';
import * as fs from 'fs';
import type { CampaignManifest } from '../nvx-benchmark-campaign';

export interface LifecycleEvidence {
  artifactPreflightStartedMs: number;
  artifactPreflightCompletedMs: number;
  runtimeReadyMs: number;
  firstWorkloadMs: number;
  workloadCompletedMs: number;
  cleanupCompletedMs: number;
  scratchBytes: number;
  hostDiskBytes: number;
  cpuUsageMicros: number;
  guestTools: { node: string; curl: string };
  cachePreparation: 'cold-cache-flushed' | 'warm-cache-primed';
}

export interface AssertionEvidence {
  assertions: Record<string, boolean>;
  resourceLimitsEnforced: boolean;
  failureCategory: string;
}

type NvxGuestToolchain = NonNullable<CampaignManifest['provenance']['nvxGuestToolchain']>;

export interface RecoveryMeasurement {
  durationMs: number;
  success: boolean;
  failureCategory: string;
  assertions: Record<string, boolean>;
  assertionFailures: string[];
  residue: string[];
  readinessConfirmed: boolean;
  terminalObserved: boolean;
  managerKilledAfterCleanupRecord: boolean;
  workloadAfterRecovery: boolean;
  guestTools?: { node: string; curl: string };
}

export function requireFinite(value: unknown, label: string, positive = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || (positive && value === 0)) {
    throw new Error(`measured evidence is missing valid ${label}`);
  }
  return value;
}

export function requireOrderedLifecycle(value: LifecycleEvidence): void {
  const ordered = [
    value.artifactPreflightStartedMs,
    value.artifactPreflightCompletedMs,
    value.runtimeReadyMs,
    value.firstWorkloadMs,
    value.workloadCompletedMs,
    value.cleanupCompletedMs,
  ];
  ordered.forEach((entry, index) => requireFinite(entry, `lifecycle timestamp ${index}`));
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index] < ordered[index - 1]) {
      throw new Error('measured lifecycle timestamps are not monotonic');
    }
  }
}

export function readJson<T>(file: string, label: string): T {
  if (!fs.existsSync(file)) throw new Error(`missing ${label}: ${file}`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
}

export function readNvxGuestToolchain(file: string): NvxGuestToolchain {
  const toolchain = readJson<NvxGuestToolchain>(file, 'NVX guest toolchain');
  if (
    !/^[0-9a-f]{64}$/i.test(toolchain.layerSha256) ||
    !/^[0-9a-f]{64}$/i.test(toolchain.packageInventorySha256) ||
    !Array.isArray(toolchain.packages) ||
    toolchain.packages.length === 0 ||
    !toolchain.packages.every((entry) => typeof entry === 'string' && entry !== '') ||
    !['bash', 'curl', 'node', 'npm'].every(
      (name) =>
        typeof toolchain.tools?.[name as keyof NvxGuestToolchain['tools']] === 'string' &&
        toolchain.tools[name as keyof NvxGuestToolchain['tools']] !== '',
    ) ||
    createHash('sha256')
      .update(`${toolchain.packages.join('\n')}\n`)
      .digest('hex') !== toolchain.packageInventorySha256 ||
    !['bash-5.2.37-r0', 'curl-8.14.1-r3', 'nodejs-22.23.2-r0', 'npm-11.6.4-r0'].every((version) =>
      toolchain.packages.includes(version),
    ) ||
    toolchain.tools.node !== 'v22.23.2' ||
    toolchain.tools.npm !== '11.6.4' ||
    !toolchain.tools.bash.includes('5.2.37') ||
    !toolchain.tools.curl.startsWith('curl 8.14.1')
  ) {
    throw new Error('invalid NVX guest toolchain provenance');
  }
  return toolchain;
}
