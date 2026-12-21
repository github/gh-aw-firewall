/**
 * Shared test setup for service unit tests.
 *
 * Re-exports the common imports used across all service test files, so each
 * test file only needs a single import from this module for the shared pieces.
 *
 * Note: `jest.mock('execa', ...)` must remain in each individual test file.
 * Jest hoists jest.mock() calls to the top of each file before imports are
 * resolved, so the factory closure cannot reference variables from an imported
 * module.
 */

export { generateDockerCompose } from '../compose-generator';
export type { WrapperConfig } from '../types';
export { baseConfig, mockNetworkConfig, useTempWorkDir } from '../test-helpers/docker-test-fixtures.test-utils';

import { isPromise } from 'node:util/types';
import type { WrapperConfig } from '../types';
import { baseConfig, useTempWorkDir } from '../test-helpers/docker-test-fixtures.test-utils';

type EnvPatch = Record<string, string | undefined>;

let envScopeActive = false;

function setEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

/** Restore overrides once the callback settles; overlapping scopes are not supported. */
export function withEnv<T>(envPatch: EnvPatch, fn: () => Promise<T>): Promise<T>;
export function withEnv<T>(envPatch: EnvPatch, fn: () => T): T;
export function withEnv<T>(envPatch: EnvPatch, fn: () => T | Promise<T>): T | Promise<T> {
  if (envScopeActive) {
    throw new Error('withEnv does not support overlapping scopes');
  }
  envScopeActive = true;
  const saved = new Map<string, string | undefined>();
  const restore = () => {
    try {
      saved.forEach((value, key) => setEnv(key, value));
    } finally {
      envScopeActive = false;
    }
  };

  let result: T | Promise<T>;
  try {
    for (const [key, value] of Object.entries(envPatch)) {
      saved.set(key, process.env[key]);
      setEnv(key, value);
    }
    result = fn();
  } catch (error) {
    restore();
    throw error;
  }
  if (isPromise(result)) {
    return result.finally(restore);
  }
  restore();
  return result;
}

/**
 * Encapsulates the repeated `let mockConfig` + `useTempWorkDir(baseConfig, …)`
 * boilerplate shared by all `agent-volumes-*.test.ts` files.
 *
 * Call this at the top level of the test file (outside any `describe` block)
 * and use the returned `getConfig` accessor inside your tests.
 *
 * @example
 * ```ts
 * const { getConfig } = useAgentVolumesTestConfig();
 * describe('agent service', () => {
 *   it('…', () => { const result = generateDockerCompose(getConfig(), …); });
 * });
 * ```
 */
export function useAgentVolumesTestConfig(): { getConfig: () => WrapperConfig } {
  let mockConfig: WrapperConfig | undefined;
  const getConfig = (): WrapperConfig => {
    if (!mockConfig) {
      throw new Error('Agent volumes test config is not initialized');
    }
    return mockConfig;
  };

  useTempWorkDir(
    baseConfig,
    (c) => {
      mockConfig = c;
    },
    getConfig,
  );
  return { getConfig };
}
