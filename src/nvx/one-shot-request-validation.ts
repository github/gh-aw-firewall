import * as path from 'path';
import type { NvxLiveMount } from './live-mount-policy';
import type { NvxOneShotExecutionRequest } from './one-shot-adapter';
import { assertNetworkPlan } from './one-shot-network-validation';
import { isWithin, pathsOverlap } from './one-shot-path-validation';

export const NVX_DEFAULT_WORKLOAD_ID = 65534;
export const NVX_ONE_SHOT_CPU_PROFILE = 'host';

export function validateNvxExecutionRequest(request: NvxOneShotExecutionRequest): void {
  assertCommand(request);
  assertIdentity(request);
  assertResources(request);
  assertMounts(request.mounts ?? []);
  assertOptionalPositiveInteger(request.timeoutMs, 'NVX timeout');
  assertNetworkPlan(request.network);
}

function assertCommand(request: NvxOneShotExecutionRequest): void {
  if (request.entrypoint.includes('\0') || !request.entrypoint.startsWith('/')) {
    throw new Error('NVX entrypoint must be an absolute path without NUL bytes');
  }
  assertKernelToken(request.entrypoint, 'NVX entrypoint');
  for (const argument of request.args ?? []) {
    assertKernelToken(argument, 'NVX one-shot argument');
  }
}

function assertIdentity(request: NvxOneShotExecutionRequest): void {
  const hostname = request.hostname ?? 'awf-nvx';
  if (
    hostname.length < 1 ||
    hostname.length > 63 ||
    hostname.startsWith('-') ||
    hostname.endsWith('-') ||
    !/^[a-z0-9-]+$/.test(hostname)
  ) {
    throw new Error(`Invalid NVX hostname: ${hostname}`);
  }
  const workloadUid = request.workloadUid ?? NVX_DEFAULT_WORKLOAD_ID;
  const workloadGid = request.workloadGid ?? NVX_DEFAULT_WORKLOAD_ID;
  assertPositiveInteger(workloadUid, 'NVX workload UID');
  assertPositiveInteger(workloadGid, 'NVX workload GID');
  if (workloadUid >= 0xffffffff || workloadGid >= 0xffffffff) {
    throw new Error('NVX workload UID and GID must be at most 4294967294');
  }
  if (
    (request.filesystem.scratch.uid !== workloadUid ||
      request.filesystem.scratch.gid !== workloadGid)
  ) {
    throw new Error(
      `NVX scratch owner ${request.filesystem.scratch.uid}:${request.filesystem.scratch.gid} ` +
      `must match workload identity ${workloadUid}:${workloadGid}`,
    );
  }
}

function assertResources(request: NvxOneShotExecutionRequest): void {
  assertOptionalPositiveInteger(request.memoryMaxBytes, 'NVX memory limit');
  assertOptionalPositiveInteger(request.pidsMax, 'NVX process limit');
  assertOptionalPositiveInteger(request.memoryMib, 'NVX guest memory');
  if (request.pidsMax !== undefined && request.pidsMax > 4194303) {
    throw new Error('NVX process limit exceeds 4194303 (including the PID 1 allowance)');
  }
  if (request.memoryMib !== undefined && request.memoryMib > 17592186044415) {
    throw new Error('NVX guest memory overflows its byte representation');
  }
  const cpuProfile = request.cpuProfile ?? NVX_ONE_SHOT_CPU_PROFILE;
  if (!/^[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(cpuProfile)) {
    throw new Error(`NVX CPU profile is invalid: ${cpuProfile}`);
  }
}

function assertMounts(mounts: readonly NvxLiveMount[]): void {
  for (const mount of mounts) {
    for (const [label, value] of [
      ['guest target', mount.guestTarget],
      ['host path', mount.hostPath],
      ...mount.deniedPaths.map((value) => ['denied path', value] as const),
      ...mount.allowedPaths.map((value) => ['allowed path', value] as const),
      ...mount.writablePaths.map((value) => ['writable path', value] as const),
    ] as const) {
      if (!path.isAbsolute(value) || value.includes('\0') || value.includes(',') || value.split('/').includes('..')) {
        throw new Error(`NVX mount ${label} must be an absolute path without NUL, commas, or parent components`);
      }
    }
    if (mount.mode !== 'ro' && mount.mode !== 'rw') {
      throw new Error(`NVX mount mode is invalid: ${String(mount.mode)}`);
    }
    if (mount.mode === 'ro' && mount.writablePaths.length > 0) {
      throw new Error(`NVX read-only mount cannot have writable paths: ${mount.guestTarget}`);
    }
    assertKernelToken(mount.guestTarget, 'NVX mount guest target');
    const target = mount.guestTarget;
    if (/[\\=,]/.test(target) || target === '/' ||
      target.slice(1).split('/').some((component) => !component || component === '.') ||
      Buffer.byteLength(target) > 4096) {
      throw new Error('NVX mount guest target must be a canonical non-root path without backslash, equals, or comma');
    }
    if (['/etc', '/run', '/run/nvx'].includes(target) ||
      ['/proc', '/sys', '/dev', '/.nvx-agent', '/etc/machine-id', '/etc/resolv.conf', '/run/nvx/time']
        .some((reserved) => target === reserved || target.startsWith(`${reserved}/`))) {
      throw new Error(`NVX mount guest target is reserved: ${target}`);
    }
    if (mount.file && (
      mount.deniedPaths.length || mount.allowedPaths.length || mount.writablePaths.length
    )) {
      throw new Error('NVX file mount cannot have directory policies');
    }
    for (const paths of [mount.deniedPaths, mount.allowedPaths, mount.writablePaths]) {
      if (paths.length > 128 || new Set(paths).size !== paths.length ||
        paths.some((candidate) => !isWithin(candidate, mount.hostPath))) {
        throw new Error('NVX mount policy must contain at most 128 distinct paths inside its share');
      }
    }
    if (mount.allowedPaths.some((allowed) =>
      !mount.deniedPaths.some((denied) => isWithin(allowed, denied)))) {
      throw new Error('NVX allowed path must be inside a denied path');
    }
  }
  for (const [index, mount] of mounts.entries()) {
    for (const other of mounts.slice(0, index)) {
      if (pathsOverlap(mount.guestTarget, other.guestTarget) ||
        pathsOverlap(mount.hostPath, other.hostPath)) {
        throw new Error('NVX mount targets and host paths must not overlap');
      }
    }
  }
}

function assertKernelToken(value: string, label: string): void {
  const bytes = Buffer.from(value);
  if (!value || /[\s\p{Cc}"]/u.test(value) ||
    bytes.some((byte) => byte === 0xa0 || (byte >= 9 && byte <= 13) || byte === 32)) {
    throw new Error(`${label} must be nonempty without whitespace, control characters, or double quotes`);
  }
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
}

function assertOptionalPositiveInteger(value: number | undefined, label: string): void {
  if (value !== undefined) assertPositiveInteger(value, label);
}
