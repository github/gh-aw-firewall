import * as path from 'path';

export const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
export const sourcePath = path.join(workflowsDir, 'smoke-enclave-build-test.md');
export const lockPath = path.join(workflowsDir, 'smoke-enclave-build-test.lock.yml');
export const issuesSourcePath = path.join(workflowsDir, 'smoke-enclave-issues-read.md');
export const issuesLockPath = path.join(workflowsDir, 'smoke-enclave-issues-read.lock.yml');
export const dynamicSourcePath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.md');
export const dynamicLockPath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.lock.yml');
export const compilerVersion = 'v1.4.12';
export const sourceDocumentedCompilerVersion = 'v1.2.3';
export const setupAction = 'github/gh-aw-actions/setup@a5fbd5748c0b601934c93f552f0290a7ce16c494';
export const gatewayImage =
  'ghcr.io/github/gh-aw-mcpg:v0.5.20@sha256:a8e95addd6ee6e49dd162f7a6944c6844dcada3e96e3b538eeddb8ffccdcac43';

export function countOccurrences(content: string, value: string): number {
  return content.split(value).length - 1;
}
