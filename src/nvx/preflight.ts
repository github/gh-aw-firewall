import { promises as fs } from 'fs';
import { NVX_ARTIFACT_SIGNER_WORKFLOW } from './artifact-manifest';
import {
  artifactDependencies,
  verifyNvxArtifacts,
  type NvxArtifactDependencies,
  type NvxPreflightHooks,
  type NvxPreflightOptions,
  type NvxPreflightResult,
} from './preflight-artifact-verification';
import {
  probeNvxHost,
  resolveTrustedNvxHostTool,
  type NvxHostProbeDependencies,
} from './preflight-host-probes';
import { assertNvxRunLayout, createNvxRunLayout } from './run-layout';

export type {
  NvxArtifactPaths,
  NvxArtifactSnapshot,
  NvxPreflightHooks,
  NvxPreflightOptions,
  NvxPreflightResult,
} from './preflight-artifact-verification';
export {
  resolveTrustedNvxHostTool,
  type NvxHostToolName,
  type NvxHostToolPaths,
  type NvxTrustedToolResolutionDependencies,
} from './preflight-host-probes';

export interface NvxPreflightDependencies extends NvxHostProbeDependencies, NvxArtifactDependencies {}

const defaultDependencies: NvxPreflightDependencies = {
  platform: process.platform,
  arch: process.arch,
  effectiveUid: process.geteuid?.() ?? -1,
  access: fs.access,
  resolveTool: resolveTrustedNvxHostTool,
  ...artifactDependencies,
};

export async function runNvxPreflight(
  options: NvxPreflightOptions,
  dependencies: NvxPreflightDependencies = defaultDependencies,
  hooks?: NvxPreflightHooks,
): Promise<NvxPreflightResult> {
  const layout = createNvxRunLayout(options.runId);
  const expectedSignerWorkflow =
    options.expectedSignerWorkflow ?? NVX_ARTIFACT_SIGNER_WORKFLOW;
  assertNvxRunLayout(layout);
  const tools = await probeNvxHost(dependencies);
  return verifyNvxArtifacts(options, layout, expectedSignerWorkflow, tools, dependencies, hooks);
}
