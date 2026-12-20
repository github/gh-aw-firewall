import { normalizeEnclavesConfig } from '../parsers/enclave-parser';
import type { RawEnclaveServerEntry } from '../types/enclave-options';

export function makeCloudHypervisorEnclaves(
  overrides: Partial<Omit<RawEnclaveServerEntry['server'], 'runtime'>> = {},
) {
  const digest = 'a'.repeat(64);
  return normalizeEnclavesConfig([{
    server: {
      runtime: 'cloud-hypervisor',
      image: `ghcr.io/example/server@sha256:${digest}`,
      port: 8080,
      healthcheck: '/',
      browser: { image: `ghcr.io/example/browser@sha256:${digest}` },
      ...overrides,
    },
  }]);
}
