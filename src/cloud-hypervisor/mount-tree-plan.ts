import type { StagedHostMountTreeOptions } from './mount-tree';
import {
  assertCleanAbsolutePath,
  assertContainedPath,
  assertNoOverlap,
  containsOrEquals,
  containsPath,
  pathDepth,
  stagedPathFor,
} from './mount-tree-paths';
import type { ResolvedMask, ResolvedOverlay } from './mount-tree-verify';

const MAX_WRITABLE_OVERLAYS = 64;
const MAX_MASKED_PATHS = 16;

export function resolveMountPlan(
  options: StagedHostMountTreeOptions,
): { overlays: ResolvedOverlay[]; masks: ResolvedMask[] } {
  const { directoryExport, plan, rootPath } = options;
  if (plan.tag !== directoryExport.tag) {
    throw new Error(
      `Mount plan tag "${plan.tag}" does not match export tag "${directoryExport.tag}"`,
    );
  }
  assertCleanAbsolutePath(rootPath, `staged root for export "${directoryExport.tag}"`);
  // A staged root inside the export (or an export inside the staged root)
  // would make the recursive bind contain itself.
  if (
    rootPath === directoryExport.source ||
    containsPath(directoryExport.source, rootPath) ||
    containsPath(rootPath, directoryExport.source)
  ) {
    throw new Error(
      `Staged mount tree root ${rootPath} must be disjoint from export "${directoryExport.tag}" ` +
      `source ${directoryExport.source}`,
    );
  }
  const maskedPaths = plan.maskedPaths ?? [];
  if (plan.writableOverlays.length === 0 && maskedPaths.length === 0) {
    return { overlays: [], masks: [] };
  }
  if (directoryExport.mode === 'ro' && plan.writableOverlays.length > 0) {
    throw new Error(
      `Read-only Cloud Hypervisor export "${directoryExport.tag}" cannot receive writable overlays`,
    );
  }
  if (plan.writableOverlays.length > MAX_WRITABLE_OVERLAYS) {
    throw new Error(
      `Cloud Hypervisor export "${directoryExport.tag}" exceeds ${MAX_WRITABLE_OVERLAYS} writable overlays`,
    );
  }
  if (maskedPaths.length > MAX_MASKED_PATHS) {
    throw new Error(
      `Cloud Hypervisor export "${directoryExport.tag}" exceeds ${MAX_MASKED_PATHS} masked paths`,
    );
  }
  const destinations: string[] = [];
  const overlays = plan.writableOverlays.map((overlay) => {
    const label = `export "${directoryExport.tag}" overlay`;
    if (overlay.kind !== 'file' && overlay.kind !== 'directory') {
      throw new Error(`Invalid ${label} kind: ${String(overlay.kind)}`);
    }
    assertCleanAbsolutePath(overlay.source, `${label} source`);
    assertCleanAbsolutePath(overlay.destination, `${label} destination`);
    assertContainedPath(directoryExport.source, overlay.source, `${label} source`);
    assertContainedPath(directoryExport.source, overlay.destination, `${label} destination`);
    assertNoOverlap(destinations, overlay.destination, label);
    destinations.push(overlay.destination);
    return {
      source: overlay.source,
      stagedDestination: stagedPathFor(rootPath, directoryExport.source, overlay.destination),
      kind: overlay.kind,
    };
  });

  const maskDestinations: string[] = [];
  const masks = maskedPaths.map((mask) => {
    const label = `export "${directoryExport.tag}" mask`;
    assertCleanAbsolutePath(mask.destination, `${label} destination`);
    assertContainedPath(directoryExport.source, mask.destination, `${label} destination`);
    assertNoOverlap(maskDestinations, mask.destination, label);
    // A mask can never overlap a writable overlay: one hides the path from
    // the guest entirely, the other re-exposes host content there. Letting
    // both apply to the same path would make the outcome depend on staging
    // order instead of failing closed.
    if (destinations.some((existing) => containsOrEquals(existing, mask.destination))) {
      throw new Error(
        `Cloud Hypervisor ${label} destination overlaps a writable overlay: ${mask.destination}`,
      );
    }
    maskDestinations.push(mask.destination);
    return { stagedDestination: stagedPathFor(rootPath, directoryExport.source, mask.destination) };
  });

  // Shallow paths first so a parent mount point always exists before a child.
  return {
    overlays: overlays.sort(
      (left, right) => pathDepth(left.stagedDestination) - pathDepth(right.stagedDestination),
    ),
    masks: masks.sort(
      (left, right) => pathDepth(left.stagedDestination) - pathDepth(right.stagedDestination),
    ),
  };
}
