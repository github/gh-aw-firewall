import schema from '../awf-config-schema.json';
import type { EnclaveBrowserExecutorConfig, EnclaveServerExecutorConfig } from '../types/enclave-options';

const entry = schema.properties.enclaves.items.properties;
const server = entry.server.properties;
const limits = server.limits.properties;
const browser = server.browser.properties;
const browserLimits = browser.limits.properties;

const RESERVED_WRITABLE_ROOTS = new Set([
  'proc', 'sys', 'dev', 'etc', 'usr', 'bin', 'sbin', 'lib', 'lib64', 'boot', 'root', 'tmp', 'busybox',
]);

function matches(value: unknown, rule: { pattern: string; maxLength?: number }): value is string {
  return typeof value === 'string' && (rule.maxLength === undefined || value.length <= rule.maxLength)
    // eslint-disable-next-line security/detect-non-literal-regexp -- Patterns come only from the bundled schema.
    && new RegExp(rule.pattern).test(value);
}

/** Validates additional container tmpfs mount paths for a server or browser enclave. */
export function validateServerWritablePaths(
  writablePaths: unknown,
  errors: string[],
  path = 'enclaves[].server.writablePaths',
): void {
  if (!Array.isArray(writablePaths)) {
    errors.push(`${path} must be an array of absolute container paths`);
    return;
  }
  if (writablePaths.length > server.writable_paths.maxItems) {
    errors.push(`${path} may declare at most ${server.writable_paths.maxItems} paths`);
  }
  const seen = new Set<string>();
  for (const mountPath of writablePaths) {
    if (!matches(mountPath, server.writable_paths.items)) {
      errors.push(`${path} contains an invalid path: ${String(mountPath)}`);
      continue;
    }
    const segments = mountPath.slice(1).split('/');
    if (segments.some((segment) => segment === '.' || segment === '..')) {
      errors.push(`${path} cannot contain relative path segments: ${mountPath}`);
      continue;
    }
    if (RESERVED_WRITABLE_ROOTS.has(segments[0])) {
      errors.push(`${path} cannot mount over reserved path /${segments[0]}: ${mountPath}`);
      continue;
    }
    if (seen.has(mountPath)) {
      errors.push(`${path} contains duplicate path: ${mountPath}`);
      continue;
    }
    seen.add(mountPath);
  }
}

/** Validates a paired Cloud Hypervisor browser enclave configuration. */
export function validateEnclaveBrowser(
  config: EnclaveBrowserExecutorConfig,
  serverRuntime: EnclaveServerExecutorConfig['runtime'],
  errors: string[],
): void {
  const path = 'enclaves[].server.browser';
  if (config.enabled !== true) errors.push(`${path} must be enabled`);
  if (config.runtime !== 'cloud-hypervisor') {
    errors.push(`${path}.runtime must be "cloud-hypervisor"; no Docker fallback is permitted`);
  }
  if (serverRuntime !== 'cloud-hypervisor') {
    errors.push(`${path} requires enclaves[].server.runtime to be "cloud-hypervisor"; no Docker fallback is permitted`);
  }
  if (typeof config.receipts !== 'boolean') errors.push(`${path}.receipts must be boolean`);
  if (!matches(config.image, browser.image)) {
    errors.push(`${path}.image must be a registry-qualified OCI image pinned by SHA-256 digest`);
  }
  if (!matches(config.memoryLimit, browserLimits.memory_limit)) {
    errors.push(`${path}.memoryLimit is not a valid Docker size`);
  }
  if (!matches(config.tmpfsLimit, browserLimits.tmpfs_limit)) {
    errors.push(`${path}.tmpfsLimit is not a valid Docker size`);
  }
  if (!matches(config.shmLimit, browserLimits.shm_limit)) {
    errors.push(`${path}.shmLimit is not a valid Docker size`);
  }
  if (!matches(config.cpuLimit, browserLimits.cpu_limit)) {
    errors.push(`${path}.cpuLimit must be a positive Docker --cpus value`);
  }
  validateServerWritablePaths(config.writablePaths, errors, `${path}.writablePaths`);
  if (!Array.isArray(config.redactHeaders)) {
    errors.push(`${path}.redactHeaders must be an array of lowercase HTTP header names`);
  } else {
    if (config.redactHeaders.length > browser.redact_headers.maxItems) {
      errors.push(`${path}.redactHeaders may declare at most ${browser.redact_headers.maxItems} headers`);
    }
    const seenHeaders = new Set<string>();
    for (const header of config.redactHeaders) {
      if (!matches(header, browser.redact_headers.items)) {
        errors.push(`${path}.redactHeaders contains an invalid header name: ${String(header)}`);
      } else if (seenHeaders.has(header)) {
        errors.push(`${path}.redactHeaders contains duplicate header: ${header}`);
      } else {
        seenHeaders.add(header);
      }
    }
  }
  for (const [name, value, rule] of [
    ['readinessTimeout', config.readinessTimeout, browser.readiness_timeout],
    ['pidsLimit', config.pidsLimit, browserLimits.pids_limit],
    ['maxRequests', config.maxRequests, browserLimits.max_requests],
    ['maxRequestBytes', config.maxRequestBytes, browserLimits.max_request_bytes],
    ['maxResponseBytes', config.maxResponseBytes, browserLimits.max_response_bytes],
    ['requestsPerSecond', config.requestsPerSecond, browserLimits.requests_per_second],
    ['requestTimeoutMs', config.requestTimeoutMs, browserLimits.request_timeout_ms],
  ] as const) {
    if (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum) {
      errors.push(`${path}.${name} must be an integer between ${rule.minimum} and ${rule.maximum}`);
    }
  }
  if (config.maxStaticAssetRequests !== undefined) {
    const rule = browserLimits.max_static_asset_requests;
    if (!Number.isInteger(config.maxStaticAssetRequests)
      || config.maxStaticAssetRequests < rule.minimum
      || config.maxStaticAssetRequests > rule.maximum) {
      errors.push(`${path}.maxStaticAssetRequests must be an integer between ${rule.minimum} and ${rule.maximum}`);
    }
  }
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
  if (!matches(config.tmpfsLimit, limits.tmpfs_limit)) {
    errors.push(`${path}.tmpfsLimit is not a valid Docker size`);
  }
  if (!matches(config.cpuLimit, limits.cpu_limit)) {
    errors.push(`${path}.cpuLimit must be a positive Docker --cpus value`);
  }
  validateServerWritablePaths(config.writablePaths, errors);
  for (const [name, value, rule] of [
    ['port', config.port, server.port],
    ['readinessTimeout', config.readinessTimeout, server.readiness_timeout],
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
  if (config.browser !== undefined) {
    validateEnclaveBrowser(config.browser, config.runtime, errors);
  }
}
