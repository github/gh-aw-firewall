import * as path from 'path';
import type { CloudHypervisorOptions } from '../types/runtime-options';

export function customRootfsPolicy(config: CloudHypervisorOptions, primaryWithoutEnclaves: boolean) {
  const {
    customRootfsPath: file, customRootfsSha256: digest,
    customRootfsAttestationRepo: repo, customRootfsSignerWorkflow: workflow,
  } = config;
  if ([file, digest, repo, workflow].every(value => value === undefined)) return undefined;
  if (!primaryWithoutEnclaves || config.selfHosted || !config.previewEnabled) {
    throw new Error('Custom rootfs requires a GitHub-hosted Cloud Hypervisor primary without enclaves');
  }
  if (config.developmentAllowUnattestedArtifacts || config.sha256) {
    throw new Error('Custom rootfs requires release attestation without development overrides');
  }
  if (!file || !path.isAbsolute(file) || file.includes('\0') || file.includes('${{')) {
    throw new Error('Custom rootfs requires a literal absolute path');
  }
  if (!digest || !/^[a-fA-F0-9]{64}$/.test(digest)) {
    throw new Error('Custom rootfs requires a literal 64-character hexadecimal SHA-256');
  }
  if (!repo || !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/.test(repo)
    || repo.endsWith('/.') || repo.endsWith('/..')) {
    throw new Error('Custom rootfs requires an attestation repository in OWNER/REPO form');
  }
  const prefix = `${repo}/.github/workflows/`;
  if (!workflow?.startsWith(prefix) || !/^[a-zA-Z0-9_.-]+\.ya?ml$/.test(workflow.slice(prefix.length))) {
    throw new Error(`Custom rootfs requires a literal signer workflow under ${prefix}`);
  }
  return { file, digest: digest.toLowerCase(), repo, workflow };
}
