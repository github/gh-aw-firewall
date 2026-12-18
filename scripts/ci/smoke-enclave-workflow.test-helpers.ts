import * as path from 'path';

export const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
export const sourcePath = path.join(workflowsDir, 'smoke-enclave-build-test.md');
export const lockPath = path.join(workflowsDir, 'smoke-enclave-build-test.lock.yml');
export const issuesSourcePath = path.join(workflowsDir, 'smoke-enclave-issues-read.md');
export const issuesLockPath = path.join(workflowsDir, 'smoke-enclave-issues-read.lock.yml');
export const dynamicSourcePath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.md');
export const dynamicLockPath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.lock.yml');
export const compilerVersion = 'v1.4.15';
export const sourceDocumentedCompilerVersion = 'v1.2.3';
export const setupAction =
  'github/gh-aw-actions/setup@d07a5b1faab1b49fe2a841f847c519f03a53eb71';
export const gatewayImage =
  'ghcr.io/github/gh-aw-mcpg:v0.5.21@sha256:356c8bc3afc73379fe8aa4bc56d60c79ea97f8562130c3f7d457380aaa22e562';

export function countOccurrences(content: string, value: string): number {
  return content.split(value).length - 1;
}
