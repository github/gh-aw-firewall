import type { NvxLayerArtifact } from './filesystem-builder';

export { assertNetworkPolicy } from './one-shot-network-validation';
export { assertContained, assertRegularFile, assertSafeDiskPath } from './one-shot-path-validation';
export {
  NVX_DEFAULT_WORKLOAD_ID,
  NVX_ONE_SHOT_CPU_PROFILE,
  validateNvxExecutionRequest,
} from './one-shot-request-validation';

export function orderedLayers(layers: readonly NvxLayerArtifact[]): readonly NvxLayerArtifact[] {
  const order = new Map([
    ['distro', 0],
    ['runtime', 1],
    ['custom', 2],
  ]);
  return [...layers].sort((left, right) =>
    (order.get(left.role) ?? Number.MAX_SAFE_INTEGER) -
    (order.get(right.role) ?? Number.MAX_SAFE_INTEGER)
  );
}

export function assertUuid(value: string, label: string): void {
  if (
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
      value,
    )
  ) {
    throw new Error(`${label} must be a canonical lowercase UUID`);
  }
}

export function assertSha256(value: string, label: string): void {
  if (!/^[a-f0-9]{64}$/.test(value)) {
    throw new Error(`${label} must be a lowercase SHA-256 digest`);
  }
}

export function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
