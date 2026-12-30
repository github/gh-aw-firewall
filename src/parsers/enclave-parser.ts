import {
  DEFAULT_BROWSER_REDACT_HEADERS,
  ENCLAVE_AGENT_EXECUTOR_DEFAULTS,
  ENCLAVE_SCRIPT_EXECUTOR_DEFAULTS,
  type EnclaveBrowserExecutorConfig,
  type EnclaveRepository,
  type EnclavesConfig,
  type RawEnclaveAgentEntry,
  type RawEnclaveBrowserConfig,
  type RawEnclaveEntry,
  type RawEnclaveScriptEntry,
  type RawEnclaveServerEntry,
  type RawEnclaveTestcontainersEntry,
  type RawEnclavesConfig,
} from '../types/enclave-options';
import { validateServerWritablePaths } from '../enclave/preflight-server';
import { resolveRunSandboxBackend, validateRunSandboxBackend } from '../enclave/run-backend';
import { validateWithSchema } from '../schema-validator';

function normalizeBrowser(
  browser: RawEnclaveBrowserConfig,
  serverRuntime: 'cloud-hypervisor' | 'docker',
  defaultImage?: () => string,
): EnclaveBrowserExecutorConfig {
  const runtime = browser.runtime ?? 'cloud-hypervisor';
  if (runtime !== 'cloud-hypervisor' || serverRuntime !== 'cloud-hypervisor') {
    throw new Error(
      'enclaves[].server.browser requires the cloud-hypervisor backend for both server and browser; '
      + 'no Docker fallback is permitted',
    );
  }
  const limits = browser.limits ?? {};
  const writablePaths = [...(browser.writable_paths ?? [])];
  const pathErrors: string[] = [];
  validateServerWritablePaths(writablePaths, pathErrors, 'enclaves[].server.browser.writablePaths');
  if (pathErrors.length) throw new Error(pathErrors.join('; '));
  let image = browser.image;
  if (image === undefined) {
    if (!defaultImage) throw new Error('enclaves[].server.browser.image is required');
    image = defaultImage();
  }
  return {
    enabled: true,
    runtime,
    image,
    readinessTimeout: browser.readiness_timeout ?? 60,
    writablePaths,
    redactHeaders: [...(browser.redact_headers ?? DEFAULT_BROWSER_REDACT_HEADERS)],
    receipts: browser.receipts ?? true,
    memoryLimit: limits.memory_limit ?? '2g',
    cpuLimit: limits.cpu_limit ?? '2',
    pidsLimit: limits.pids_limit ?? 512,
    tmpfsLimit: limits.tmpfs_limit ?? '256m',
    shmLimit: limits.shm_limit ?? '256m',
    maxRequests: limits.max_requests ?? 512,
    ...(limits.max_static_asset_requests !== undefined && {
      maxStaticAssetRequests: limits.max_static_asset_requests,
    }),
    maxRequestBytes: limits.max_request_bytes ?? 131072,
    maxResponseBytes: limits.max_response_bytes ?? 4194304,
    requestsPerSecond: limits.requests_per_second ?? 50,
    requestTimeoutMs: limits.request_timeout_ms ?? 15000,
  };
}

/**
 * Production assembly context. `defaultBrowserImage` resolves AWF's
 * release-pinned browser runner when a browser enclave omits `image`.
 */
export interface EnclaveSelection {
  primaryRuntime?: string;
  defaultBrowserImage?: () => string;
  imageManifest?: boolean;
}

function normalizeServer(
  { server, timeout }: RawEnclaveServerEntry,
  defaultBrowserImage?: () => string,
): EnclavesConfig {
  const limits = server.limits ?? {};
  const runtime = server.runtime ?? 'cloud-hypervisor';
  const writablePaths = [...(server.writable_paths ?? [])];
  const pathErrors: string[] = [];
  validateServerWritablePaths(writablePaths, pathErrors);
  if (pathErrors.length) throw new Error(pathErrors.join('; '));
  const browser = server.browser
    ? normalizeBrowser(server.browser, runtime, defaultBrowserImage)
    : undefined;
  return {
    enabled: true,
    privateRepos: [],
    executors: {
      script: { ...ENCLAVE_SCRIPT_EXECUTOR_DEFAULTS },
      agent: { ...ENCLAVE_AGENT_EXECUTOR_DEFAULTS, repos: [] },
    },
    server: {
      enabled: true,
      image: server.image,
      port: server.port,
      healthcheck: server.healthcheck,
      readinessTimeout: server.readiness_timeout ?? 30,
      writablePaths,
      runtime,
      timeout: timeout ?? 600,
      receipts: server.receipts ?? false,
      memoryLimit: limits.memory_limit ?? '512m',
      cpuLimit: limits.cpu_limit ?? '1',
      pidsLimit: limits.pids_limit ?? 128,
      tmpfsLimit: limits.tmpfs_limit ?? '64m',
      maxRequests: limits.max_requests ?? 500,
      maxRequestBytes: limits.max_request_bytes ?? 65536,
      maxResponseBytes: limits.max_response_bytes ?? 65536,
      requestsPerSecond: limits.requests_per_second ?? 10,
      requestTimeoutMs: limits.request_timeout_ms ?? 10000,
      ...(browser !== undefined && { browser }),
    },
  };
}

function normalizeTestcontainers({ testcontainers, timeout }: RawEnclaveTestcontainersEntry): EnclavesConfig {
  const limits = testcontainers.limits ?? {};
  return {
    enabled: true,
    privateRepos: [],
    executors: {
      script: { ...ENCLAVE_SCRIPT_EXECUTOR_DEFAULTS },
      agent: { ...ENCLAVE_AGENT_EXECUTOR_DEFAULTS, repos: [] },
    },
    testcontainers: {
      enabled: true,
      runtime: testcontainers.runtime ?? 'docker',
      builds: testcontainers.builds ?? false,
      ...(testcontainers.allowed_registries !== undefined && {
        allowedRegistries: [...testcontainers.allowed_registries],
      }),
      ...(testcontainers.allowed_images !== undefined && {
        allowedImages: [...testcontainers.allowed_images],
      }),
      network: testcontainers.network ?? 'internal',
      ryuk: testcontainers.ryuk ?? 'scoped-broker',
      workspaceMounts: testcontainers.workspace_mounts ?? 'readonly',
      timeout: timeout ?? 1800,
      receipts: testcontainers.receipts ?? true,
      maxContainers: limits.max_containers ?? 8,
      maxTotalContainers: limits.max_total_containers ?? 64,
      memoryLimit: limits.memory_limit ?? '2g',
      totalMemoryLimit: limits.total_memory_limit ?? '6g',
      cpuLimit: limits.cpu_limit ?? '2',
      pidsLimit: limits.pids_limit ?? 256,
      tmpfsLimit: limits.tmpfs_limit ?? '256m',
      maxPorts: limits.max_ports ?? 32,
      pullTimeout: limits.pull_timeout ?? 120,
    },
  };
}

function isScriptEntry(entry: RawEnclaveEntry): entry is RawEnclaveScriptEntry {
  return Object.prototype.hasOwnProperty.call(entry, 'script');
}

function isAgentEntry(entry: RawEnclaveEntry): entry is RawEnclaveAgentEntry {
  return Object.prototype.hasOwnProperty.call(entry, 'agent');
}

/**
 * Merges the per-entry repository lists into the single shared catalog.
 *
 * Repositories declared by more than one executor entry MUST agree on their
 * sensitivity: both executors debit the same live per-repository budget, so a
 * conflicting declaration is preserved as a duplicate and rejected by
 * `validateEnclavesConfig` rather than silently resolved here.
 */
function mergeRepositories(entries: RawEnclaveEntry[]): EnclaveRepository[] {
  const merged: EnclaveRepository[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    for (const repository of entry.repos ?? []) {
      const key = `${repository.repo.toLowerCase()}\u0000${repository.sensitivity}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push({ ...repository });
    }
  }
  return merged;
}

function entryCommon(entry: RawEnclaveScriptEntry | RawEnclaveAgentEntry | undefined): object {
  if (!entry) return {};
  return {
    ...(entry.runtime !== undefined && { runtime: entry.runtime }),
    ...(entry.image !== undefined && { image: entry.image }),
    ...(entry.memoryLimit !== undefined && { memoryLimit: entry.memoryLimit }),
    ...(entry.cpuLimit !== undefined && { cpuLimit: entry.cpuLimit }),
    ...(entry.pidsLimit !== undefined && { pidsLimit: entry.pidsLimit }),
    ...(entry.tmpfsLimit !== undefined && { tmpfsLimit: entry.tmpfsLimit }),
    ...(entry.maxOutputBytes !== undefined && { maxOutputBytes: entry.maxOutputBytes }),
    ...(entry.maxInvocations !== undefined && { maxInvocations: entry.maxInvocations }),
  };
}

/**
 * Normalizes the gh-aw keyed-array enclave frontmatter into AWF's trusted
 * runtime configuration.
 *
 * A standalone server defaults to Cloud Hypervisor. Repository entries must
 * carry exactly one `script` or `agent` key, with at most one of each.
 * Production assembly supplies the primary selection to inherit omitted
 * runtimes and reject conflicts. Without it this is a structural normalizer
 * for trusted executor-level tooling; run validation still checks consistency.
 */
export function normalizeEnclavesConfig(
  raw: (RawEnclaveScriptEntry | RawEnclaveAgentEntry)[] | undefined,
  selection?: EnclaveSelection,
): EnclavesConfig | undefined;
export function normalizeEnclavesConfig(
  raw: RawEnclavesConfig | undefined,
  selection?: EnclaveSelection,
): EnclavesConfig | undefined;
export function normalizeEnclavesConfig(
  raw: RawEnclavesConfig | undefined,
  selection?: EnclaveSelection,
): EnclavesConfig | undefined {
  if (!raw) return undefined;
  if (!Array.isArray(raw)) {
    throw new Error('enclaves must be an array of executor entries');
  }
  const server = raw.find((entry): entry is RawEnclaveServerEntry => 'server' in entry);
  if (server) {
    if (raw.length !== 1) throw new Error('enclaves[].server must be the only enclave entry');
    const errors = validateWithSchema({ enclaves: raw });
    if (errors.length) throw new Error(errors.join('; '));
    if (selection?.imageManifest && server.server.browser?.image !== undefined) {
      throw new Error('container.images cannot be combined with enclaves[].server.browser.image');
    }
    return validateSelection(normalizeServer(server, selection?.defaultBrowserImage), selection);
  }
  const testcontainers = raw.find(
    (entry): entry is RawEnclaveTestcontainersEntry => 'testcontainers' in entry,
  );
  if (testcontainers) {
    if (raw.length !== 1) throw new Error('enclaves[].testcontainers must be the only enclave entry');
    const errors = validateWithSchema({ enclaves: raw });
    if (errors.length) throw new Error(errors.join('; '));
    return validateSelection(normalizeTestcontainers(testcontainers), selection);
  }

  let script: RawEnclaveScriptEntry | undefined;
  let agent: RawEnclaveAgentEntry | undefined;

  for (const entry of raw) {
    const scriptEntry = isScriptEntry(entry);
    const agentEntry = isAgentEntry(entry);
    if (scriptEntry === agentEntry) {
      throw new Error('each enclaves entry must declare exactly one "script" or "agent" key');
    }
    if (scriptEntry) {
      if (entry.dynamic !== undefined) {
        throw new Error('enclaves[].dynamic is agent-only and cannot be declared on a "script" entry');
      }
      if (script) throw new Error('enclaves may declare at most one "script" entry');
      script = entry;
    } else if (agentEntry) {
      if (entry.dynamic !== undefined && (entry.repos ?? []).length > 0) {
        throw new Error('enclaves[].dynamic and enclaves[].repos are mutually exclusive on the same entry');
      }
      if (agent) throw new Error('enclaves may declare at most one "agent" entry');
      agent = entry;
    }
  }

  const backend = selection && raw.length > 0
    ? resolveRunSandboxBackend(selection.primaryRuntime)
    : undefined;
  if (backend === 'nvx') {
    throw new Error('NVX enclaves are not implemented; no runtime fallback is permitted');
  }
  const normalized: EnclavesConfig = {
    enabled: raw.length > 0,
    privateRepos: mergeRepositories(raw),
    executors: {
      script: {
        ...ENCLAVE_SCRIPT_EXECUTOR_DEFAULTS,
        ...(backend !== undefined && { runtime: backend }),
        ...entryCommon(script),
        ...script?.script,
        enabled: script !== undefined,
        timeout: script?.timeout ?? ENCLAVE_SCRIPT_EXECUTOR_DEFAULTS.timeout,
      },
      agent: {
        ...ENCLAVE_AGENT_EXECUTOR_DEFAULTS,
        ...(backend !== undefined && { runtime: backend }),
        ...entryCommon(agent),
        ...agent?.agent,
        enabled: agent !== undefined,
        timeout: agent?.timeout ?? ENCLAVE_AGENT_EXECUTOR_DEFAULTS.timeout,
        repos: agent?.repos ?? [],
        ...(agent?.dynamic !== undefined && { dynamic: agent.dynamic }),
      },
    },
  };
  return validateSelection(normalized, selection);
}

function validateSelection(normalized: EnclavesConfig, selection?: { primaryRuntime?: string }): EnclavesConfig {
  if (selection) {
    const errors = validateRunSandboxBackend(selection.primaryRuntime, normalized);
    if (errors.length) throw new Error(errors.join('; '));
  }
  return normalized;
}
