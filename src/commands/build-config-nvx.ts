import type { WrapperConfig } from '../types';
import {
  NVX_DEFAULT_MEMORY_MIB,
  NVX_DEFAULT_MEMORY_MAX_BYTES,
  NVX_DEFAULT_MOUNT_POLICY,
  NVX_DEFAULT_PIDS_MAX,
  NVX_MOUNT_POLICIES,
  type NvxMountPolicy,
} from '../types/runtime-options';
import type { ParsedCliOptions } from './parsed-cli-options';
import { parsePositiveIntegerOption } from './parse-positive-integer-option';

/**
 * Builds the NVX preview one-shot microVM runtime config (artifacts plus
 * memory/pids/scratch settings). `--container-runtime nvx` requires
 * explicit `--nvx-preview` opt-in and full artifact configuration, enforced
 * by `assertNvxRuntimeCompatibility` in `src/nvx/runtime-validation.ts`.
 */
export function buildNvxConfig(
  options: ParsedCliOptions,
): WrapperConfig['nvx'] {
  const selected = options.containerRuntime === 'nvx';
  const configured = options.nvxPreview === true
    || ([
      'nvxMountPolicy',
      'nvxLayer',
      'nvxArtifactManifest',
      'nvxArtifactManifestBundle',
      'nvxSignerWorkflow',
      'nvxOpenvmm',
      'nvxKernel',
      'nvxInitramfs',
      'nvxMemoryMib',
      'nvxMemoryMaxBytes',
      'nvxPidsMax',
      'nvxScratchBytes',
    ] as const).some((key) => options[key] !== undefined);
  if (!selected && !configured) return undefined;

  return {
    previewEnabled: options.nvxPreview === true,
    mountPolicy: parseNvxMountPolicy(options.nvxMountPolicy),
    layerPath: options.nvxLayer,
    artifactManifestPath: options.nvxArtifactManifest,
    artifactManifestBundlePath: options.nvxArtifactManifestBundle,
    signerWorkflow: options.nvxSignerWorkflow,
    openvmmPath: options.nvxOpenvmm,
    kernelPath: options.nvxKernel,
    initramfsPath: options.nvxInitramfs,
    memoryMib: parsePositiveIntegerOption(
      options.nvxMemoryMib,
      '--nvx-memory-mib',
      NVX_DEFAULT_MEMORY_MIB,
    ),
    memoryMaxBytes: parsePositiveIntegerOption(
      options.nvxMemoryMaxBytes,
      '--nvx-memory-max-bytes',
      NVX_DEFAULT_MEMORY_MAX_BYTES,
    ),
    pidsMax: parsePositiveIntegerOption(
      options.nvxPidsMax,
      '--nvx-pids-max',
      NVX_DEFAULT_PIDS_MAX,
    ),
    scratchBytes: options.nvxScratchBytes === undefined
      ? undefined
      : parseScratchBytesOption(options.nvxScratchBytes),
  };
}

function parseNvxMountPolicy(value: unknown): NvxMountPolicy {
  const policy = value ?? NVX_DEFAULT_MOUNT_POLICY;
  if (
    typeof policy !== 'string' ||
    !NVX_MOUNT_POLICIES.includes(policy as NvxMountPolicy)
  ) {
    throw new Error(
      '--nvx-mount-policy must be "workspace-only" or "workspace-and-tool-cache"',
    );
  }
  return policy as NvxMountPolicy;
}

function parseScratchBytesOption(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error('--nvx-scratch-bytes must be a positive integer');
  }
  return parsed;
}
