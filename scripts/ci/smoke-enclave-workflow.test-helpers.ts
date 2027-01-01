import * as path from 'path';

export const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
export const sourcePath = path.join(workflowsDir, 'smoke-enclave-build-test.md');
export const lockPath = path.join(workflowsDir, 'smoke-enclave-build-test.lock.yml');
export const issuesSourcePath = path.join(workflowsDir, 'smoke-enclave-issues-read.md');
export const issuesLockPath = path.join(workflowsDir, 'smoke-enclave-issues-read.lock.yml');
export const dynamicSourcePath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.md');
export const dynamicLockPath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.lock.yml');
export const compilerVersion = 'v1.5.7';
export const sourceDocumentedCompilerVersion = 'v1.2.3';
export const setupAction =
  'github/gh-aw-actions/setup@02143a4a506f066de7127bbe151c649bf983ff4e';
export const gatewayImage =
  'ghcr.io/github/gh-aw-mcpg:v0.6.1@sha256:148086295489201e68acc86fcf79a0fa5d4f8eb67a5c6c5115878bb8fe70ca40';

export function countOccurrences(content: string, value: string): number {
  return content.split(value).length - 1;
}
