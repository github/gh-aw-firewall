import schema from '../awf-config-schema.json';
import type { EnclaveServerExecutorConfig } from '../types/enclave-options';

const entry = schema.properties.enclaves.items.properties;
const server = entry.server.properties;
const limits = server.limits.properties;

function matches(value: unknown, rule: { pattern: string; maxLength?: number }): value is string {
  return typeof value === 'string' && (rule.maxLength === undefined || value.length <= rule.maxLength)
    // eslint-disable-next-line security/detect-non-literal-regexp -- Patterns come only from the bundled schema.
    && new RegExp(rule.pattern).test(value);
}

/** Recheck fully normalized host inputs, including callers that bypass file parsing. */
export function validateEnclaveServer(config: EnclaveServerExecutorConfig, errors: string[]): void {
  const path = 'enclaves[].server';
  if (config.enabled !== true) errors.push(`${path} must be enabled`);
  if (!server.runtime.enum.includes(config.runtime)) errors.push(`${path}.runtime is not supported`);
  if (typeof config.receipts !== 'boolean') errors.push(`${path}.receipts must be boolean`);
  if (!matches(config.image, server.image)) {
    errors.push(`${path}.image must be a registry-qualified OCI image pinned by SHA-256 digest`);
  }
  if (!matches(config.healthcheck, server.healthcheck)
    || new URL(config.healthcheck, 'http://localhost').pathname.startsWith('//')) {
    errors.push(`${path}.healthcheck must be an origin-relative HTTP path`);
  }
  if (!matches(config.memoryLimit, limits.memory_limit)) {
    errors.push(`${path}.memoryLimit is not a valid Docker size`);
  }
  if (!matches(config.cpuLimit, limits.cpu_limit)) {
    errors.push(`${path}.cpuLimit must be a positive Docker --cpus value`);
  }
  for (const [name, value, rule] of [
    ['port', config.port, server.port],
    ['timeout', config.timeout, entry.timeout],
    ['pidsLimit', config.pidsLimit, limits.pids_limit],
    ['maxRequests', config.maxRequests, limits.max_requests],
    ['maxRequestBytes', config.maxRequestBytes, limits.max_request_bytes],
    ['maxResponseBytes', config.maxResponseBytes, limits.max_response_bytes],
    ['requestsPerSecond', config.requestsPerSecond, limits.requests_per_second],
    ['requestTimeoutMs', config.requestTimeoutMs, limits.request_timeout_ms],
  ] as const) {
    if (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum) {
      errors.push(`${path}.${name} must be an integer between ${rule.minimum} and ${rule.maximum}`);
    }
  }
}
