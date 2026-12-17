import schema from '../awf-config-schema.json';
import type { EnclaveTestcontainersConfig } from '../types/enclave-options';

const entry = schema.properties.enclaves.items.properties;
const tc = entry.testcontainers.properties;
const limits = tc.limits.properties;

function matches(value: unknown, rule: { pattern: string; maxLength?: number }): value is string {
  return typeof value === 'string' && (rule.maxLength === undefined || value.length <= rule.maxLength)
    // eslint-disable-next-line security/detect-non-literal-regexp -- Patterns come only from the bundled schema.
    && new RegExp(rule.pattern).test(value);
}

/** Validates normalized testcontainers enclave config. */
export function validateEnclaveTestcontainers(config: EnclaveTestcontainersConfig, errors: string[]): void {
  const path = 'enclaves[].testcontainers';
  if (config.enabled !== true) errors.push(`${path} must be enabled`);
  if (config.runtime !== 'docker') {
    errors.push(`${path}.runtime "${config.runtime}" is not implemented yet; use "docker"`);
  }
  if (config.builds !== undefined && config.builds !== false) {
    errors.push(`${path}.builds requires a disposable per-run builder; the runner's Docker daemon cannot isolate build cache. Set builds to false.`);
  }
  if (!tc.network.enum.includes(config.network)) errors.push(`${path}.network is not supported`);
  if (!tc.ryuk.enum.includes(config.ryuk)) errors.push(`${path}.ryuk is not supported`);
  if (!tc.workspace_mounts.enum.includes(config.workspaceMounts)) {
    errors.push(`${path}.workspaceMounts is not supported`);
  }
  if (!matches(config.memoryLimit, limits.memory_limit)) {
    errors.push(`${path}.memoryLimit is not a valid Docker size`);
  }
  if (!matches(config.totalMemoryLimit, limits.total_memory_limit)) {
    errors.push(`${path}.totalMemoryLimit is not a valid Docker size`);
  }
  if (!matches(config.cpuLimit, limits.cpu_limit)) {
    errors.push(`${path}.cpuLimit must be a positive Docker --cpus value`);
  }
  if (!matches(config.tmpfsLimit, limits.tmpfs_limit)) {
    errors.push(`${path}.tmpfsLimit is not a valid Docker size`);
  }
  for (const [name, value, rule] of [
    ['timeout', config.timeout, entry.timeout],
    ['maxContainers', config.maxContainers, limits.max_containers],
    ['maxTotalContainers', config.maxTotalContainers, limits.max_total_containers],
    ['pidsLimit', config.pidsLimit, limits.pids_limit],
    ['maxPorts', config.maxPorts, limits.max_ports],
    ['pullTimeout', config.pullTimeout, limits.pull_timeout],
  ] as const) {
    if (!Number.isInteger(value) || value < rule.minimum || value > rule.maximum) {
      errors.push(`${path}.${name} must be an integer between ${rule.minimum} and ${rule.maximum}`);
    }
  }
  if (config.maxTotalContainers < config.maxContainers) {
    errors.push(`${path}.maxTotalContainers must be >= maxContainers`);
  }
}
