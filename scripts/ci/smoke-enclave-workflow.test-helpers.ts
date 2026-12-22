import * as path from 'path';

export const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
export const sourcePath = path.join(workflowsDir, 'smoke-enclave-build-test.md');
export const lockPath = path.join(workflowsDir, 'smoke-enclave-build-test.lock.yml');
export const issuesSourcePath = path.join(workflowsDir, 'smoke-enclave-issues-read.md');
export const issuesLockPath = path.join(workflowsDir, 'smoke-enclave-issues-read.lock.yml');
export const dynamicSourcePath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.md');
export const dynamicLockPath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.lock.yml');
export const compilerVersion = 'v1.5.2';
export const sourceDocumentedCompilerVersion = 'v1.2.3';
export const setupAction =
  'github/gh-aw-actions/setup@4bcc7135c236032df66ab735a059a9e6f0c23ac2';
export const gatewayImage =
  'ghcr.io/github/gh-aw-mcpg:v0.6.0@sha256:5eee4c6cbe6185ae729019e070470a82a915297bf8c8fb26702f79636185e630';

export function countOccurrences(content: string, value: string): number {
  return content.split(value).length - 1;
}
