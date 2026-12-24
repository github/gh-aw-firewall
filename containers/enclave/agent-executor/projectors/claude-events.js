/* global module, require */
'use strict';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { allowed, integer } = require('./shared');

const CLAUDE_STAGES = [
  'claude-first-byte', 'claude-initialized', 'claude-response', 'claude-tool-requested',
  'claude-tool-completed', 'claude-permission-denied', 'claude-api-retry', 'claude-result', 'claude-stream-summary',
  'claude-startup-failure',
];

function projectClaudeFields(value, event) {
  for (const key of ['shellAvailable', 'toolError', 'resultError', 'stdoutObserved',
    'stderrObserved', 'captureTruncated']) {
    if (typeof value[key] === 'boolean') event[key] = value[key];
  }
  if (allowed(value.permissionMode, ['default', 'auto', 'acceptEdits', 'bypassPermissions', 'unknown'])) {
    event.permissionMode = value.permissionMode;
  }
  if (allowed(value.outputState, ['present', 'empty', 'unavailable'])) event.outputState = value.outputState;
  if (allowed(value.toolClass, ['shell', 'file-read', 'file-write', 'output-write', 'search', 'unknown'])) {
    event.toolClass = value.toolClass;
  }
  if (value.stage === 'claude-startup-failure' && allowed(value.classification, [
    'unknown-option', 'invalid-option-value', 'missing-option-value',
    'invalid-settings', 'invalid-mcp-config', 'unknown',
  ])) event.classification = value.classification;
  if (value.httpStatus === null || (integer(value.httpStatus)
    && [400, 401, 403, 404, 408, 429, 500, 502, 503, 504, 529].includes(value.httpStatus))) {
    event.httpStatus = value.httpStatus;
  }
}

function latestByTool(events = [], event) {
  return [...events.filter(item => item.toolClass !== event.toolClass), event];
}

function collectClaudeEvent(event, result) {
  if (event.stage === 'claude-stream-summary') result.claudeStreamSummary = event;
  if (event.stage === 'claude-startup-failure') result.claudeStartupFailure = event;
  if (event.stage === 'claude-result') result.claudeResult = event;
  if (event.stage === 'claude-permission-denied') {
    result.claudePermissionDenials = latestByTool(result.claudePermissionDenials, event);
  }
  if (event.stage === 'claude-tool-completed' && event.toolError === true) {
    result.claudeToolErrors = latestByTool(result.claudeToolErrors, event);
  }
}

module.exports = { CLAUDE_STAGES, projectClaudeFields, collectClaudeEvent };
