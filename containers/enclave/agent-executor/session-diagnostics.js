/* global TextDecoder, module, require */
'use strict';

/* eslint-disable @typescript-eslint/no-require-imports */
const { OUTPUT_PATHS, record, integer, allowed, identity } = require('./projectors/shared');
const { projectStorageProbe } = require('./projectors/storage-probe');
const { projectOutputVerification, projectOutputNormalization, projectOutputSnapshot } = require('./projectors/output');
const { projectResources } = require('./projectors/resources');
const { CLAUDE_STAGES, projectClaudeFields, collectClaudeEvent } = require('./projectors/claude-events');
/* eslint-enable @typescript-eslint/no-require-imports */

const PROJECTORS = new Map([
  ['storage-probe', projectStorageProbe],
  ['output-verification', projectOutputVerification],
  ['output-normalization', projectOutputNormalization],
  ['output-snapshot', projectOutputSnapshot],
  ['resource-snapshot', projectResources],
]);

const MAX_SESSION_BYTES = 1024 * 1024;
const MAX_EVENTS = 32;
const PATHS = [
  'copilot-executable', 'codex-executable', 'claude-executable', 'seed-directory', 'task-input', 'schema-input', 'output-file',
  'session-log', 'agent-directory', 'copilot-log-directory', 'codex-log-directory', 'claude-log-directory', 'github-agent-id', 'github-bearer',
  'temporary-directory', 'shared-memory',
];
const STAGES = [
  'configuration-accepted', 'input-accepted', 'runtime-paths-ready', 'preflight-completed',
  'engine-launch-attempt', 'engine-started', 'engine-completed', 'output-normalization-started',
  'output-normalized', 'output-write-attempt', 'output-written',
  ...CLAUDE_STAGES,
];
const CATEGORIES = [
  'configuration-invalid', 'input-invalid', 'engine-failed', 'result-write-failed', 'deadline-exceeded',
  'result-read-failed', 'result-reset-failed', 'result-empty', 'result-too-large',
  'result-invalid-utf8', 'result-whitespace-only', 'diagnostic-encoding-failed',
  'not-found', 'permission-denied', 'not-executable', 'not-directory', 'is-directory',
  'read-only-filesystem', 'os-error', 'startup-crash',
  'no-space', 'quota-exceeded', 'file-too-large', 'io-error', 'symlink-loop',
  'operation-not-permitted', 'too-many-open-files',
];
const FILE_OPERATIONS = [
  'output-reset', 'output-read', 'output-write', 'task-input-read', 'schema-input-read',
  'github-agent-id-read', 'github-bearer-read', 'github-mcp-config-write',
  'redaction-agent-id-read', 'redaction-bearer-read', 'copilot-diagnostics-read',
  ...['memory.current', 'memory.peak', 'memory.max', 'memory.events'].map(id => `resource-${id}-read`),
];
const OPERATIONS = [
  'engine-launch', 'github-mcp-config-chmod', 'preflight-seed-directory-list',
  'copilot-diagnostics-scan', 'copilot-diagnostics-lstat', 'resource-entry-lstat', 'resource-directory-walk',
  ...FILE_OPERATIONS.flatMap(id => [id, `${id}-open`, `${id}-close`]),
  ...['stat', 'open', 'write', 'close'].map(id => `session-log-${id}`),
  ...PATHS.flatMap(id => [`preflight-${id}`, `preflight-${id}-stat`]),
  ...['home-directory', 'copilot-directory', 'copilot-log-directory',
    'codex-directory', 'codex-log-directory', 'claude-directory', 'claude-log-directory']
    .map(id => `runtime-path-creation-${id}`),
  ...['agent-directory', 'temporary-directory', 'shared-memory'].map(id => `resource-${id}-statvfs`),
  ...OUTPUT_PATHS.flatMap(id => [`snapshot-${id}-stat`, `snapshot-${id}-lstat`]),
  'verify-output-link-lstat', 'verify-output-link-readlink',
  ...['direct', 'alias'].flatMap(id =>
    ['open', 'fstat', 'validate', 'read', 'close'].map(op => `verify-output-${id}-${op}`)),
];

function projectEvent(value) {
  const result = {};
  if (value.event === 'progress' && allowed(value.stage, STAGES)) {
    result.event = 'progress';
    result.stage = value.stage;
    if (typeof value.valid === 'boolean') result.valid = value.valid;
    if (CLAUDE_STAGES.includes(value.stage)) projectClaudeFields(value, result);
  } else if (value.event === 'preflight' && allowed(value.path, PATHS)) {
    result.event = 'preflight';
    result.path = value.path;
    if (allowed(value.type, ['file', 'directory', 'missing', 'other', 'forbidden-seed-mount'])) result.type = value.type;
    for (const key of ['exists', 'executable', 'writable']) {
      if (typeof value[key] === 'boolean') result[key] = value[key];
    }
    if (value.path === 'session-log') {
      for (const key of ['uid', 'gid', 'writerUid', 'writerGid', 'parentUid', 'parentGid']) {
        if (integer(value[key])) result[key] = identity(value[key]);
      }
      for (const key of ['mode', 'parentMode']) {
        if (integer(value[key]) && value[key] <= 0o7777) result[key] = value[key];
      }
      if (integer(value.links) && value.links <= 1_000_000) result.links = value.links;
      for (const key of ['parentTraversable', 'mountWritable']) {
        if (typeof value[key] === 'boolean') result[key] = value[key];
      }
      if (allowed(value.failedCheck, [
        'session-parent-stat', 'session-mount-statvfs', 'session-log-stat', 'session-log-open',
      ])) result.failedCheck = value.failedCheck;
      if (allowed(value.failureCategory, CATEGORIES)) result.failureCategory = value.failureCategory;
      if (integer(value.failureErrno) && value.failureErrno <= 4095) result.failureErrno = value.failureErrno;
    }
  } else if (value.event === 'failure' && allowed(value.category, CATEGORIES)) {
    result.event = 'failure';
    result.category = value.category;
  } else if (value.event === 'operation-error') {
    if (!allowed(value.operation, OPERATIONS) || !allowed(value.category, CATEGORIES)) return undefined;
    result.event = 'operation-error';
    result.operation = value.operation;
    result.category = value.category;
    if (integer(value.errno) && value.errno <= 4095) result.errno = value.errno;
    if (typeof value.fatal === 'boolean') result.fatal = value.fatal;
  } else if (value.event === 'engine-result' || value.event === 'engine-retry') {
    result.event = value.event;
    if (integer(value.signal) && value.signal <= 64) result.signal = value.signal;
  } else if (value.event === 'success') {
    result.event = 'success';
  } else {
    return undefined;
  }
  if (value.exitCode === null || (Number.isInteger(value.exitCode)
      && typeof value.exitCode === 'number' && value.exitCode >= -64 && value.exitCode <= 255)) {
    result.exitCode = value.exitCode;
  }
  return result;
}

function projectTimelineEvent(value, result) {
  const event = projectEvent(value);
  if (!event) return false;
  result.lastEvent = event;
  if (event.event === 'progress') collectClaudeEvent(event, result);
  if (event.event === 'failure' || (event.event === 'operation-error' && event.fatal !== false)) {
    result.failure ??= event;
  }
  if (event.event === 'operation-error') {
    result.operationErrors ??= [];
    if (result.operationErrors.length === 16) result.operationErrors.shift();
    result.operationErrors.push(event);
  }
  if (result.events.length < MAX_EVENTS) result.events.push(event);
  else result.dropped += 1;
  return true;
}

/** Shared host/broker boundary: retain closed metadata, never guest text or stream payloads. */
function projectEnclaveSessionDiagnostics(bytes) {
  if (bytes.length > MAX_SESSION_BYTES) return { status: 'oversized' };
  if (bytes.length === 0) return { status: 'empty', bytes: 0 };
  const result = {
    status: 'invalid', bytes: bytes.length, events: [], rejected: 0, dropped: 0,
  };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { status: 'invalid', bytes: bytes.length };
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    let value;
    try {
      value = record(JSON.parse(line));
    } catch {
      result.rejected += 1;
      continue;
    }
    if (!value) {
      result.rejected += 1;
      continue;
    }
    const projector = PROJECTORS.get(value.event) ?? projectTimelineEvent;
    if (projector(value, result)) result.status = 'captured';
    else result.rejected += 1;
  }
  return result;
}

module.exports = { projectEnclaveSessionDiagnostics, OPERATIONS };
