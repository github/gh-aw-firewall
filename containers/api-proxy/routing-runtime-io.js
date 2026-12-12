/**
 * The input and output directories belong to the proxy alone and are the only
 * channel back to the host, so every file there is opened with O_NOFOLLOW and
 * checked for size and link count before it is parsed.
 */

'use strict';

const privateFs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const { TextDecoder } = require('util');
const { MAX_SUBAGENTS_FILE_BYTES } = require('./routing-contract');
const { createRoutingError, RoutingError } = require('./routing-errors');

/**
 * Read the staged conversation the planner classifies.
 *
 * @param {string} filePath Path inside the private input directory.
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<unknown>} Parsed conversation.
 * @throws {RoutingError} Always a routing error, so parse details never surface.
 */
async function loadRoutingConversation(filePath, { signal } = {}) {
  if (signal?.aborted) {
    throw createRoutingError('routing_cancelled', 'Model routing was cancelled');
  }
  try {
    return readPrivateRoutingJson(filePath, 1_048_576);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RoutingError) {
      throw createRoutingError('routing_contract_error', 'The private routing conversation is invalid');
    }
    throw createRoutingError('routing_configuration_error', 'The private routing conversation is unavailable');
  }
}

async function loadRoutingSubagents(filePath, { signal } = {}) {
  if (signal?.aborted) {
    throw createRoutingError('routing_cancelled', 'Model routing was cancelled');
  }
  try {
    return readPrivateRoutingJson(filePath, MAX_SUBAGENTS_FILE_BYTES);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError || error instanceof RoutingError) {
      throw createRoutingError('routing_contract_error', 'The private routing sub-agents file is invalid');
    }
    throw createRoutingError('routing_configuration_error', 'The private routing sub-agents file is unavailable');
  }
}

const STAGED_ADAPTIVE_BYTES = 64 * 1024;

/**
 * The job AWF itself runs in, which the evidence summary must name: gh-aw's workflow ID (the
 * lock file name without `.lock.yml`), the run ID and the attempt.
 */
function adaptiveJob(env = process.env) {
  const file = (env.GITHUB_WORKFLOW_REF || '').trim().split('@')[0].split('/').pop() || '';
  return Object.freeze({
    workflow: file.endsWith('.lock.yml') ? file.slice(0, -'.lock.yml'.length) : file.replace(/\.ya?ml$/, ''),
    run_id: (env.GITHUB_RUN_ID || '').trim(),
    attempt: Number.parseInt((env.GITHUB_RUN_ATTEMPT || '1').trim(), 10),
  });
}

/**
 * Read the evidence summary the host staged from `apiProxy.routing.adaptiveSummaryFile`: an
 * envelope saying whether the host found the file, and the parsed summary if so. Anything the
 * host could not stage is invalid evidence, so the run routes ordinarily with that reason.
 */
function loadAdaptiveInput(filePath, env = process.env) {
  const job = adaptiveJob(env);
  let staged;
  try {
    staged = readPrivateRoutingJson(filePath, STAGED_ADAPTIVE_BYTES);
  } catch {
    return Object.freeze({ job, summary: 'invalid' });
  }
  if (staged?.status === 'missing') return Object.freeze({ job, summary: null });
  // A present file that holds JSON null is invalid evidence; null alone means no file.
  if (staged?.status === 'present' && staged.summary !== undefined && staged.summary !== null) {
    return Object.freeze({ job, summary: staged.summary });
  }
  return Object.freeze({ job, summary: 'invalid' });
}

/**
 * Read and parse a JSON file from the private routing directories.
 *
 * Validates the opened descriptor rather than the path, so the file cannot be
 * swapped for a link or grown between the check and the read.
 *
 * @param {string} filename
 * @param {number} [maxBytes]
 * @returns {unknown}
 */
function readPrivateRoutingJson(filename, maxBytes = 16_384) {
  const descriptor = privateFs.openSync(filename,
    privateFs.constants.O_RDONLY | privateFs.constants.O_NOFOLLOW | privateFs.constants.O_NONBLOCK);
  try {
    const stat = privateFs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > maxBytes) {
      throw createRoutingError('routing_contract_error', 'Invalid private routing file');
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = privateFs.readSync(descriptor, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length > maxBytes) throw createRoutingError('routing_contract_error', 'Oversized private routing file');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length)));
  } finally {
    privateFs.closeSync(descriptor);
  }
}

function hasRoutingDecision(outputDir) {
  return privateFs.existsSync(path.join(outputDir, 'selection.json')) ||
    privateFs.existsSync(path.join(outputDir, 'failure.json'));
}

function assertFreshRoutingOutput(outputDir) {
  if (hasRoutingDecision(outputDir) ||
      privateFs.existsSync(path.join(outputDir, 'runtime-failure.json')) ||
      privateFs.existsSync(path.join(outputDir, 'complete.json'))) {
    throw createRoutingError('routing_contract_error', 'Stale routing results cannot be reused');
  }
}

/**
 * Write a routing result the host will read, atomically and exactly once.
 *
 * The host treats the first result it sees as authoritative, so an existing
 * file is an error rather than something to overwrite.
 *
 * @param {string} outputDir
 * @param {string} name
 * @param {object} record
 */
function publishRoutingResult(outputDir, name, record) {
  const content = JSON.stringify(record);
  if (Buffer.byteLength(content) > 16_384) {
    throw createRoutingError('routing_contract_error', 'Routing result exceeds its byte limit');
  }
  const filename = path.join(outputDir, name);
  const temporary = path.join(outputDir, `.${randomUUID()}.tmp`);
  try {
    if (privateFs.existsSync(filename)) throw createRoutingError('routing_contract_error', 'Routing result already exists');
    privateFs.writeFileSync(temporary, content, { flag: 'wx', mode: 0o600 });
    privateFs.renameSync(temporary, filename);
  } finally {
    privateFs.rmSync(temporary, { force: true });
  }
}

module.exports = {
  adaptiveJob,
  assertFreshRoutingOutput,
  hasRoutingDecision,
  loadAdaptiveInput,
  loadRoutingConversation,
  loadRoutingSubagents,
  publishRoutingResult,
  readPrivateRoutingJson,
};
