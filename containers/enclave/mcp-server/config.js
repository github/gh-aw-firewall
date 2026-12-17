'use strict';

const fs = require('fs');
const path = require('path');
const {
  MAX_ENCLAVE_TIMEOUT_SECONDS,
  MAX_RESULT_BYTES,
  MAX_SCRIPT_BYTES,
} = require('../../bounded-execution/finite-disclosure');
const { ENCLAVE_SENSITIVITIES, ENCLAVE_SENSITIVITY_RUN_BITS } = require('../../bounded-execution/sensitivity-policy');
const { parsePrivateRepositorySeedMap } = require('../../bounded-execution/repository-staging');
const {
  ENCLAVE_INVOCATION_LABEL,
  ENCLAVE_RUN_LABEL,
} = require('../script-executor/script-runner-spec');
const { MAX_TASK_BYTES } = require('../agent-executor/framing');

const SEEDS_DIR = '/srv/awf/seeds';
const WORK_DIR = '/srv/awf/work';
const SEED_MAP_PATH = '/srv/awf/seed-map.json';
const CAPABILITY_DIR = '/run/awf-enclave-mcp';
const CAPABILITY_PATH = path.join(CAPABILITY_DIR, 'auth-token');
const CONTROL_DIR = '/run/awf-enclave-mcp-control';
const AUDIT_DIR = '/var/log/awf-enclave';
const READY_PATH = path.join(CONTROL_DIR, 'server.ready');
const TOOL_CALL_BUDGET_PATH = path.join(CONTROL_DIR, 'tool-call-budget.json');
const MCP_PORT = 8080;
const HOST_EXECUTOR_DIR = '/run/awf-enclave-host-executor';

/**
 * Fixed agent-enclave mount points and identity. Never caller-supplied.
 *
 * The seccomp profile is the audited no-network sandbox profile the script
 * executor already uses, shipped into the server image a second time under an
 * enclave-specific name so both executors stay pinned to one reviewed policy.
 */
const AGENT_SECCOMP_PATH = '/opt/awf/enclave-seccomp.json';
const AGENT_MOUNT_DIR = '/agent';
const AGENT_SEED_PATH = '/awf/seed';
const AGENT_TASK_PATH = '/awf/task.txt';
const AGENT_SCHEMA_PATH = '/awf/schema.json';
const AGENT_UID = 65534;
const AGENT_GID = 65534;
const AGENT_SUPPORTED_BACKENDS = new Set(['docker', 'gvisor']);
const AGENT_SUPPORTED_ENGINES = new Set(['copilot', 'codex', 'claude']);
const AGENT_SUPPORTED_PROFILES = new Set(['openai', 'anthropic']);
const AGENT_CONTAINER_PREFIX = 'awf-enclave-agent';
const GITHUB_AGENT_ID_FILE = '/run/awf-enclave-mcp/github-agent-id';
/** Broker-side mount of AWF's private dynamic-admission channel. */
const DELEGATION_CHANNEL_DIR = '/run/awf-enclave-delegation';
/** Invocation-private path the executor reads its delegated bearer from. */
const ENCLAVE_GITHUB_BEARER_PATH = '/run/awf-enclave-github/bearer';
const DYNAMIC_SENSITIVITIES = new Set(ENCLAVE_SENSITIVITIES);

function requireEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable: ${name}`);
  return value;
}

function positiveInt(name, fallback, maximum = Number.MAX_SAFE_INTEGER) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer between 1 and ${maximum}`);
  }
  return value;
}

function optionalPositiveInt(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  return positiveInt(name, 1);
}

function dockerSize(name, fallback) {
  const value = process.env[name] || fallback;
  if (!/^[1-9][0-9]*[bkmgBKMG]$/.test(value)) {
    throw new Error(`${name} must be a Docker size such as 64m`);
  }
  return value.toLowerCase();
}

function loadConfig(files = fs) {
  const executorBackend = requireEnv('AWF_ENCLAVE_BACKEND');
  if (executorBackend === 'cloud-hypervisor' || executorBackend === 'docker') {
    return loadHostConfig('script', loadServerConfig(files));
  }
  if (executorBackend !== 'docker' && executorBackend !== 'gvisor') {
    throw new Error('AWF_ENCLAVE_BACKEND must be docker or gvisor');
  }
  const primaryBackend = requireEnv('AWF_ENCLAVE_PRIMARY_BACKEND');
  if (!['docker', 'gvisor', 'sbx', 'cloud-hypervisor'].includes(primaryBackend)) {
    throw new Error('AWF_ENCLAVE_PRIMARY_BACKEND is unsupported');
  }
  const cpuLimit = process.env.AWF_ENCLAVE_CPU || '1';
  if (!/^(?:[0-9]{1,2})(?:\.[0-9]{1,3})?$/.test(cpuLimit) || Number(cpuLimit) <= 0) {
    throw new Error('AWF_ENCLAVE_CPU must be a positive decimal');
  }
  const timeoutSeconds = positiveInt(
    'AWF_ENCLAVE_TIMEOUT',
    30,
    MAX_ENCLAVE_TIMEOUT_SECONDS,
  );
  const capability = files.readFileSync(CAPABILITY_PATH, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(capability)) {
    throw new Error('Enclave capability file does not contain an AWF capability');
  }

  return {
    seedsDir: SEEDS_DIR,
    workDir: WORK_DIR,
    seedMapPath: SEED_MAP_PATH,
    hostWorkDir: requireEnv('AWF_ENCLAVE_HOST_WORK_DIR'),
    listenHost: process.env.AWF_ENCLAVE_LISTEN_HOST || '0.0.0.0',
    listenPort: MCP_PORT,
    controlDir: CONTROL_DIR,
    readyPath: READY_PATH,
    auditDir: AUDIT_DIR,
    querySeccompPath: '/opt/awf/script-seccomp.json',
    queryMountDir: '/query',
    queryScriptPath: '/awf/query-script.py',
    queryUid: 65534,
    queryGid: 65534,
    queryImage: requireEnv('AWF_ENCLAVE_IMAGE'),
    executorBackend,
    primaryBackend,
    timeoutSeconds,
    maxInvocations: positiveInt('AWF_ENCLAVE_MAX_INVOCATIONS', 32),
    memoryLimit: dockerSize('AWF_ENCLAVE_MEMORY', '512m'),
    cpuLimit,
    pidsLimit: positiveInt('AWF_ENCLAVE_PIDS', 128),
    tmpfsLimit: dockerSize('AWF_ENCLAVE_TMPFS', '64m'),
    maxOutputBytes: positiveInt('AWF_ENCLAVE_MAX_OUTPUT_BYTES', MAX_RESULT_BYTES, MAX_RESULT_BYTES),
    maxScriptBytes: positiveInt('AWF_ENCLAVE_MAX_SCRIPT_BYTES', MAX_SCRIPT_BYTES, MAX_SCRIPT_BYTES),
    capability,
    runLabelKey: ENCLAVE_RUN_LABEL,
    invocationLabelKey: ENCLAVE_INVOCATION_LABEL,
    containerPrefix: 'awf-enclave-script',
  };
}

/** True when this run exposes the bounded-script executor. */
function isScriptExecutorEnabled() {
  return process.env.AWF_ENCLAVE_SCRIPT_ENABLED === 'true';
}

/** True when this run exposes the enclave-agent executor. */
function isAgentExecutorEnabled() {
  return process.env.AWF_ENCLAVE_AGENT_ENABLED === 'true';
}

/**
 * True when the agent entry admits repositories dynamically (ADR 0001).
 *
 * A dynamic entry has no static seed catalog: it never mounts `/awf/seed`,
 * never reads a seed map, and never holds a job token.
 */
function isDynamicAdmissionEnabled() {
  return process.env.AWF_ENCLAVE_AGENT_DYNAMIC_ENABLED === 'true';
}

/**
 * True when AWF staged an immutable seed catalog for this run.
 *
 * Absent, the value defaults to `true` so a pinned older AWF release — which
 * never sets it — keeps its existing static behaviour. A dynamic-only run sets
 * it explicitly to `false`.
 */
function isSeedMapEnabled() {
  return !process.env.AWF_ENCLAVE_SERVER_SOCKET && process.env.AWF_ENCLAVE_SEED_MAP_ENABLED !== 'false';
}

/**
 * Loads the shared, executor-independent server settings.
 *
 * Used on every start, including agent-only runs where no script-executor
 * environment is present at all.
 */
function loadServerConfig(files = fs) {
  const serverSocket = process.env.AWF_ENCLAVE_SERVER_SOCKET;
  const serverRuntime = serverSocket ? requireEnv('AWF_ENCLAVE_SERVER_RUNTIME') : undefined;
  const browserSocket = process.env.AWF_ENCLAVE_BROWSER_SOCKET;
  if (serverSocket !== undefined && (serverSocket !== '/run/awf-server/http.sock'
      || !['docker', 'cloud-hypervisor'].includes(serverRuntime)
      || isScriptExecutorEnabled() || isAgentExecutorEnabled() || isDynamicAdmissionEnabled())) {
    throw new Error('Invalid server-only enclave configuration');
  }
  if (browserSocket !== undefined && (browserSocket !== '/run/awf-server/browser.sock'
      || serverSocket !== '/run/awf-server/http.sock'
      || serverRuntime !== 'cloud-hypervisor')) {
    throw new Error('Invalid browser enclave configuration');
  }
  const primaryBackend = requireEnv('AWF_ENCLAVE_PRIMARY_BACKEND');
  if (!['docker', 'gvisor', 'sbx', 'cloud-hypervisor'].includes(primaryBackend)) {
    throw new Error('AWF_ENCLAVE_PRIMARY_BACKEND is unsupported');
  }
  const capability = files.readFileSync(CAPABILITY_PATH, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(capability)) {
    throw new Error('Enclave capability file does not contain an AWF capability');
  }
  return {
    seedMapPath: SEED_MAP_PATH,
    seedMapEnabled: isSeedMapEnabled(),
    serverSocket,
    serverRuntime,
    browserSocket,
    runId: resolveRunId(),
    listenHost: process.env.AWF_ENCLAVE_LISTEN_HOST || '0.0.0.0',
    listenPort: MCP_PORT,
    controlDir: CONTROL_DIR,
    readyPath: READY_PATH,
    auditDir: AUDIT_DIR,
    primaryBackend,
    capability,
    // Optional run-wide enclave tool-call cap; omission means unlimited.
    maxToolCalls: optionalPositiveInt('AWF_ENCLAVE_MAX_TOOL_CALLS'),
    toolCallBudgetPath: TOOL_CALL_BUDGET_PATH,
  };
}

/**
 * Resolves the AWF-generated run id.
 *
 * Static runs can also recover it from the seed map, but a dynamic-only run
 * stages no seed catalog at all, so AWF passes it explicitly.
 */
function resolveRunId() {
  const runId = process.env.AWF_ENCLAVE_RUN_ID;
  if (runId !== undefined && runId !== '') {
    if (!/^[0-9a-f]{16,64}$/.test(runId)) {
      throw new Error('AWF_ENCLAVE_RUN_ID is not an AWF-generated run identifier');
    }
    return runId;
  }
  if (!isSeedMapEnabled()) {
    throw new Error('AWF_ENCLAVE_RUN_ID is required when no seed catalog is staged');
  }
  return undefined;
}

/**
 * Loads the trusted enclave-agent executor configuration.
 *
 * Every value here is AWF configuration delivered through the server's own
 * environment: image, runtime backend, engine, profile, model, API-proxy
 * endpoint, dedicated network, mount points, identity, resource bounds, and
 * disclosure bounds. A request can express none of them.
 */
function loadAgentConfig(server, files = fs) {
  const backend = requireEnv('AWF_ENCLAVE_AGENT_BACKEND');
  if (backend === 'cloud-hypervisor' || backend === 'docker') return loadHostConfig('agent', server);
  if (!AGENT_SUPPORTED_BACKENDS.has(backend)) {
    throw new Error(`Unsupported AWF_ENCLAVE_AGENT_BACKEND: ${backend}`);
  }
  const engine = requireEnv('AWF_ENCLAVE_AGENT_ENGINE');
  if (!AGENT_SUPPORTED_ENGINES.has(engine)) {
    throw new Error(`Unsupported AWF_ENCLAVE_AGENT_ENGINE: ${engine}`);
  }
  const profile = requireEnv('AWF_ENCLAVE_AGENT_PROFILE');
  if (!AGENT_SUPPORTED_PROFILES.has(profile)) {
    throw new Error(`Unsupported AWF_ENCLAVE_AGENT_PROFILE: ${profile}`);
  }
  if ((engine === 'claude' && profile !== 'anthropic')
    || (engine === 'codex' && profile !== 'openai')) {
    throw new Error('Enclave agent engine and provider profile do not match');
  }
  const apiEndpoint = requireEnv('AWF_ENCLAVE_AGENT_API_ENDPOINT');
  if (!/^http:\/\/[0-9a-zA-Z.:-]+$/.test(apiEndpoint)) {
    throw new Error('AWF_ENCLAVE_AGENT_API_ENDPOINT must be a bare http origin');
  }
  const network = requireEnv('AWF_ENCLAVE_AGENT_NETWORK');
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(network)) {
    throw new Error('AWF_ENCLAVE_AGENT_NETWORK is not a Docker network name');
  }
  const cpuLimit = process.env.AWF_ENCLAVE_AGENT_CPU || '1';
  const githubEnabled = process.env.AWF_ENCLAVE_AGENT_GITHUB_ENABLED === 'true';
  const dynamicEnabled = isDynamicAdmissionEnabled();
  if (githubEnabled && dynamicEnabled) {
    throw new Error('An enclave entry declares a static GitHub profile and a dynamic policy');
  }
  let dynamicChannelDir;
  let dynamicSensitivity;
  let dynamicGithubMcpUrl;
  if (dynamicEnabled) {
    dynamicChannelDir = process.env.AWF_ENCLAVE_AGENT_DYNAMIC_CHANNEL_DIR;
    if (dynamicChannelDir !== DELEGATION_CHANNEL_DIR) {
      throw new Error('AWF_ENCLAVE_AGENT_DYNAMIC_CHANNEL_DIR is not the fixed private path');
    }
    dynamicSensitivity = process.env.AWF_ENCLAVE_AGENT_DYNAMIC_SENSITIVITY;
    if (!DYNAMIC_SENSITIVITIES.has(dynamicSensitivity)) {
      throw new Error('AWF_ENCLAVE_AGENT_DYNAMIC_SENSITIVITY is not a supported sensitivity');
    }
    dynamicGithubMcpUrl = process.env.AWF_ENCLAVE_AGENT_DYNAMIC_GITHUB_MCP_URL;
    if (!/^http:\/\/[0-9.]+:[0-9]+\/mcp\/github$/.test(dynamicGithubMcpUrl || '')) {
      throw new Error('AWF_ENCLAVE_AGENT_DYNAMIC_GITHUB_MCP_URL must be a fixed IPv4 MCP endpoint');
    }
  }
  const githubProfile = process.env.AWF_ENCLAVE_AGENT_GITHUB_PROFILE;
  const githubMcpUrl = process.env.AWF_ENCLAVE_AGENT_GITHUB_MCP_URL;
  const githubAgentIdPath = process.env.AWF_ENCLAVE_AGENT_GITHUB_AGENT_ID_PATH;
  const githubGatewayContainer = process.env.AWF_ENCLAVE_AGENT_GITHUB_GATEWAY_CONTAINER;
  if (dynamicEnabled && !/^[A-Za-z0-9][A-Za-z0-9_.-]{7,127}$/.test(githubGatewayContainer || '')) {
    // A dynamic entry reaches the same shared gateway as the static profile,
    // so the per-launch network-isolation proof needs its real container name.
    throw new Error('AWF_ENCLAVE_AGENT_GITHUB_GATEWAY_CONTAINER is invalid');
  }
  let githubAgentId;
  if (githubEnabled) {
    if (githubProfile !== 'issues-read-v1') {
      throw new Error('AWF_ENCLAVE_AGENT_GITHUB_PROFILE must be issues-read-v1');
    }
    if (!/^http:\/\/[0-9.]+:[0-9]+\/mcp\/github$/.test(githubMcpUrl || '')) {
      throw new Error('AWF_ENCLAVE_AGENT_GITHUB_MCP_URL must be a fixed IPv4 MCP endpoint');
    }
    if (githubAgentIdPath !== GITHUB_AGENT_ID_FILE) {
      throw new Error('AWF_ENCLAVE_AGENT_GITHUB_AGENT_ID_PATH is not the fixed private path');
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{7,127}$/.test(githubGatewayContainer || '')) {
      throw new Error('AWF_ENCLAVE_AGENT_GITHUB_GATEWAY_CONTAINER is invalid');
    }
    githubAgentId = files.readFileSync(githubAgentIdPath, 'utf8').trim();
    if (!/^[A-Za-z0-9_-]{32,128}$/.test(githubAgentId)) {
      throw new Error('Enclave GitHub MCP agent identity is invalid');
    }
  }
  if (!/^(?:[0-9]{1,2})(?:\.[0-9]{1,3})?$/.test(cpuLimit) || Number(cpuLimit) <= 0) {
    throw new Error('AWF_ENCLAVE_AGENT_CPU must be a positive decimal');
  }
  const maxModelRequests = optionalPositiveInt('AWF_ENCLAVE_AGENT_MAX_MODEL_REQUESTS');
  const maxModelTokens = optionalPositiveInt('AWF_ENCLAVE_AGENT_MAX_MODEL_TOKENS');
  const modelBudgetSecret = process.env.AWF_ENCLAVE_AGENT_MODEL_BUDGET_SECRET;
  if (
    (maxModelRequests !== undefined || maxModelTokens !== undefined) &&
    !/^[0-9a-f]{64}$/.test(modelBudgetSecret || '')
  ) {
    throw new Error('Model budget enforcement requires a trusted proxy capability secret');
  }

  return {
    seedsDir: SEEDS_DIR,
    workDir: WORK_DIR,
    auditDir: server.auditDir,
    hostWorkDir: requireEnv('AWF_ENCLAVE_AGENT_HOST_WORK_DIR'),
    hostSeedsDir: dynamicEnabled ? undefined : requireEnv('AWF_ENCLAVE_AGENT_HOST_SEEDS_DIR'),
    enclaveSeccompPath: AGENT_SECCOMP_PATH,
    enclaveMountDir: AGENT_MOUNT_DIR,
    enclaveSeedPath: AGENT_SEED_PATH,
    enclaveTaskPath: AGENT_TASK_PATH,
    enclaveSchemaPath: AGENT_SCHEMA_PATH,
    enclaveUid: AGENT_UID,
    enclaveGid: AGENT_GID,
    enclaveHostname: 'enclave-agent',
    enclaveImage: requireEnv('AWF_ENCLAVE_AGENT_IMAGE'),
    backend,
    executorBackend: backend,
    primaryBackend: server.primaryBackend,
    engine,
    profile,
    model: requireEnv('AWF_ENCLAVE_AGENT_MODEL'),
    apiEndpoint,
    network,
    timeoutSeconds: positiveInt('AWF_ENCLAVE_AGENT_TIMEOUT', 120, MAX_ENCLAVE_TIMEOUT_SECONDS),
    memoryLimit: dockerSize('AWF_ENCLAVE_AGENT_MEMORY', '1g'),
    cpuLimit,
    pidsLimit: positiveInt('AWF_ENCLAVE_AGENT_PIDS', 128),
    tmpfsLimit: dockerSize('AWF_ENCLAVE_AGENT_TMPFS', '256m'),
    maxOutputBytes: positiveInt('AWF_ENCLAVE_AGENT_MAX_OUTPUT_BYTES', MAX_RESULT_BYTES, MAX_RESULT_BYTES),
    maxPromptBytes: positiveInt('AWF_ENCLAVE_AGENT_MAX_PROMPT_BYTES', 4096, MAX_TASK_BYTES),
    maxInvocations: positiveInt('AWF_ENCLAVE_AGENT_MAX_INVOCATIONS', 8),
    maxModelRequests,
    maxModelTokens,
    modelBudgetSecret,
    githubEnabled,
    githubProfile: githubEnabled ? githubProfile : undefined,
    githubMcpUrl: githubEnabled ? githubMcpUrl : undefined,
    githubAgentId,
    githubGatewayContainer: githubEnabled || dynamicEnabled ? githubGatewayContainer : undefined,
    enclaveGithubAgentIdPath: '/run/awf-enclave-github/agent-id',
    dynamicEnabled,
    dynamicChannelDir,
    dynamicSensitivity,
    dynamicGithubMcpUrl,
    enclaveGithubBearerPath: ENCLAVE_GITHUB_BEARER_PATH,
    runLabelKey: ENCLAVE_RUN_LABEL,
    invocationLabelKey: ENCLAVE_INVOCATION_LABEL,
    containerPrefix: AGENT_CONTAINER_PREFIX,
  };
}

function loadHostConfig(kind, server) {
  const prefix = kind === 'script' ? 'AWF_ENCLAVE' : 'AWF_ENCLAVE_AGENT';
  const backend = requireEnv(`${prefix}_BACKEND`);
  const dynamicEnabled = kind === 'agent' && isDynamicAdmissionEnabled();
  if (dynamicEnabled && backend !== 'docker') {
    throw new Error('Dynamic host executor admission is not yet supported');
  }
  if (dynamicEnabled && process.env.AWF_ENCLAVE_AGENT_GITHUB_ENABLED === 'true') {
    throw new Error('An enclave entry declares a static GitHub profile and a dynamic policy');
  }
  const dynamicSensitivity = dynamicEnabled ? process.env.AWF_ENCLAVE_AGENT_DYNAMIC_SENSITIVITY : undefined;
  if (dynamicEnabled && !DYNAMIC_SENSITIVITIES.has(dynamicSensitivity)) {
    throw new Error('AWF_ENCLAVE_AGENT_DYNAMIC_SENSITIVITY is not a supported sensitivity');
  }
  const entryId = requireEnv(`${prefix}_ENTRY_ID`);
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62})$/.test(entryId)) {
    throw new Error('Invalid trusted host executor entry identity');
  }
  const runId = server.runId;
  if (!runId) throw new Error('Host executor requires an explicit AWF_ENCLAVE_RUN_ID');
  return {
    entryId,
    runId,
    executorBackend: backend,
    executorTransport: 'host',
    backend,
    primaryBackend: server.primaryBackend,
    hostExecutorSocketPath: path.join(HOST_EXECUTOR_DIR, 'executor.sock'),
    hostExecutorCapabilityPath: path.join(HOST_EXECUTOR_DIR, 'capability'),
    timeoutSeconds: positiveInt(`${prefix}_TIMEOUT`, kind === 'script' ? 30 : 120, MAX_ENCLAVE_TIMEOUT_SECONDS),
    maxInvocations: positiveInt(`${prefix}_MAX_INVOCATIONS`, kind === 'script' ? 32 : 8),
    maxOutputBytes: positiveInt(`${prefix}_MAX_OUTPUT_BYTES`, MAX_RESULT_BYTES, MAX_RESULT_BYTES),
    maxScriptBytes: positiveInt('AWF_ENCLAVE_MAX_SCRIPT_BYTES', MAX_SCRIPT_BYTES, MAX_SCRIPT_BYTES),
    maxPromptBytes: positiveInt('AWF_ENCLAVE_AGENT_MAX_PROMPT_BYTES', 4096, MAX_TASK_BYTES),
    githubEnabled: kind === 'agent' && process.env.AWF_ENCLAVE_AGENT_GITHUB_ENABLED === 'true',
    dynamicEnabled,
    dynamicSensitivity,
  };
}

function loadSeedMap(seedMapPath) {
  return parsePrivateRepositorySeedMap(
    fs.readFileSync(seedMapPath, 'utf8'),
    ENCLAVE_SENSITIVITY_RUN_BITS,
  );
}

module.exports = {
  AGENT_CONTAINER_PREFIX,
  AGENT_SECCOMP_PATH,
  AGENT_SUPPORTED_BACKENDS,
  AGENT_SUPPORTED_ENGINES,
  AGENT_SUPPORTED_PROFILES,
  AUDIT_DIR,
  CAPABILITY_PATH,
  CONTROL_DIR,
  DELEGATION_CHANNEL_DIR,
  ENCLAVE_GITHUB_BEARER_PATH,
  READY_PATH,
  SEED_MAP_PATH,
  SEEDS_DIR,
  CAPABILITY_DIR,
  WORK_DIR,
  GITHUB_AGENT_ID_FILE,
  HOST_EXECUTOR_DIR,
  isAgentExecutorEnabled,
  isDynamicAdmissionEnabled,
  isScriptExecutorEnabled,
  isSeedMapEnabled,
  loadAgentConfig,
  loadConfig,
  loadSeedMap,
  loadServerConfig,
};
