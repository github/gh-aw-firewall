import * as path from 'path';

export const workflowsDir = path.resolve(__dirname, '../../.github/workflows');
export const sourcePath = path.join(workflowsDir, 'smoke-enclave-build-test.md');
export const lockPath = path.join(workflowsDir, 'smoke-enclave-build-test.lock.yml');
export const issuesSourcePath = path.join(workflowsDir, 'smoke-enclave-issues-read.md');
export const issuesLockPath = path.join(workflowsDir, 'smoke-enclave-issues-read.lock.yml');
export const dynamicSourcePath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.md');
export const dynamicLockPath = path.join(workflowsDir, 'smoke-enclave-dynamic-issues-read.lock.yml');
export const compilerVersion = 'v1.4.5';
export const sourceDocumentedCompilerVersion = 'v1.2.3';
export const setupAction = 'github/gh-aw-actions/setup@a83eaf07e756a15e65f669eb32d00787cf5a2569';
export const gatewayImage =
  'ghcr.io/github/gh-aw-mcpg:v0.5.16@sha256:cd50cfae3acce5985985aee3964902c9358dcc809f1b68b8168cfe29b761b059';

export function countOccurrences(content: string, value: string): number {
  return content.split(value).length - 1;
}
