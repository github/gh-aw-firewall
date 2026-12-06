import * as path from 'path';

export const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
export const sourcePath = path.join(workflowsDir, 'smoke-enclave-build-test.md');
export const lockPath = path.join(workflowsDir, 'smoke-enclave-build-test.lock.yml');
export const issuesSourcePath = path.join(workflowsDir, 'smoke-enclave-issues-read.md');
export const issuesLockPath = path.join(workflowsDir, 'smoke-enclave-issues-read.lock.yml');
export const dynamicSourcePath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.md');
export const dynamicLockPath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.lock.yml');
export const compilerVersion = 'v1.4.8';
export const sourceDocumentedCompilerVersion = 'v1.2.3';
export const setupAction = 'github/gh-aw-actions/setup@77d9990c6365a3aec005be071518ac236abafce5';
export const gatewayImage =
  'ghcr.io/github/gh-aw-mcpg:v0.5.17@sha256:729e3f7660f5111f89141e4f1797b3a96020cbcd581978482fb072e78e69a343';

export function countOccurrences(content: string, value: string): number {
  return content.split(value).length - 1;
}
