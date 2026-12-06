import { requireClosedKeys, requireObject, requireString } from '../json-validation';
import { CLOUD_HYPERVISOR_RELEASE_VERSION } from '../types/runtime-options';
import {
  CLOUD_HYPERVISOR_ARTIFACT_REPOSITORY,
  CLOUD_HYPERVISOR_ARTIFACT_SIGNER_WORKFLOW,
  CLOUD_HYPERVISOR_CANDIDATE_COMMIT,
  CLOUD_HYPERVISOR_REGRESSION_COMMIT,
} from './artifact-manifest';
import type { CloudHypervisorEnclaveArtifactManifest } from './enclave-artifact-manifest';

export const CLOUD_HYPERVISOR_ENCLAVE_KERNEL_VERSION = '6.1.141';

export function parseRelease(
  value: unknown,
  schemaVersion: CloudHypervisorEnclaveArtifactManifest['schemaVersion'],
  expectedReleaseTag: string,
): CloudHypervisorEnclaveArtifactManifest['release'] {
  const release = requireObject(value, 'manifest.release');
  requireClosedKeys(release, [
    'repository',
    'sourceCommit',
    'tag',
    'workflow',
  ], 'manifest.release');
  if (release.repository !== CLOUD_HYPERVISOR_ARTIFACT_REPOSITORY) {
    throw new Error(
      `manifest.release.repository must be ${CLOUD_HYPERVISOR_ARTIFACT_REPOSITORY}`,
    );
  }
  if (release.workflow !== CLOUD_HYPERVISOR_ARTIFACT_SIGNER_WORKFLOW) {
    throw new Error(
      `manifest.release.workflow must be ${CLOUD_HYPERVISOR_ARTIFACT_SIGNER_WORKFLOW}`,
    );
  }
  if (release.tag !== expectedReleaseTag) {
    throw new Error(
      `Cloud Hypervisor enclave artifact manifest release mismatch: expected ${
        expectedReleaseTag}, got ${String(release.tag)}`,
    );
  }
  const sourceCommit = requireString(release.sourceCommit, 'manifest.release.sourceCommit');
  if (!/^[a-f0-9]{40}$/.test(sourceCommit)) {
    throw new Error('manifest.release.sourceCommit must be a lowercase 40-character Git SHA');
  }
  if (CLOUD_HYPERVISOR_REGRESSION_COMMIT !== undefined
    && (schemaVersion !== 2 || sourceCommit !== CLOUD_HYPERVISOR_REGRESSION_COMMIT)) {
    throw new Error('Regression enclave artifacts require the shared rootfs from the compiled main commit');
  }
  const candidate = CLOUD_HYPERVISOR_CANDIDATE_COMMIT !== undefined;
  if (candidate && (schemaVersion !== 2 || sourceCommit !== CLOUD_HYPERVISOR_CANDIDATE_COMMIT)) {
    throw new Error('Candidate enclave manifest requires the exact compiled source and shared schema');
  }
  return {
    repository: CLOUD_HYPERVISOR_ARTIFACT_REPOSITORY,
    workflow: CLOUD_HYPERVISOR_ARTIFACT_SIGNER_WORKFLOW,
    tag: expectedReleaseTag,
    sourceCommit,
  };
}

export function parseCompatibility(
  value: unknown,
  expectedReleaseTag: string,
): CloudHypervisorEnclaveArtifactManifest['compatibility'] {
  const compatibility = requireObject(value, 'manifest.compatibility');
  requireClosedKeys(compatibility, [
    'cloudHypervisorVersion',
    'kernelVersion',
    'supervisorVersion',
  ], 'manifest.compatibility');
  if (compatibility.cloudHypervisorVersion !== CLOUD_HYPERVISOR_RELEASE_VERSION) {
    throw new Error(
      `manifest compatibility requires Cloud Hypervisor ${
        CLOUD_HYPERVISOR_RELEASE_VERSION}`,
    );
  }
  if (compatibility.kernelVersion !== CLOUD_HYPERVISOR_ENCLAVE_KERNEL_VERSION) {
    throw new Error(
      `manifest compatibility requires kernel ${CLOUD_HYPERVISOR_ENCLAVE_KERNEL_VERSION}`,
    );
  }
  if (compatibility.supervisorVersion !== expectedReleaseTag) {
    throw new Error(
      'manifest.compatibility.supervisorVersion must match the expected AWF release tag',
    );
  }
  return {
    cloudHypervisorVersion: CLOUD_HYPERVISOR_RELEASE_VERSION,
    kernelVersion: CLOUD_HYPERVISOR_ENCLAVE_KERNEL_VERSION,
    supervisorVersion: expectedReleaseTag,
  };
}
