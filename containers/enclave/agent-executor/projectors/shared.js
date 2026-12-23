/* global module */
'use strict';

const OUTPUT_FLAGS = ['symlink', 'targetMatches', 'sameFile', 'directReadable', 'aliasReadable'];
const OUTPUT_PATHS = ['output-parent', 'output-directory', 'output-link', 'output-file'];
const SNAPSHOT_STAGES = ['before-engine', 'after-engine'];

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
}

function integer(value) {
  return Number.isSafeInteger(value) && typeof value === 'number' && value >= 0;
}

function allowed(value, values) {
  return typeof value === 'string' && values.some(item => item === value);
}

function identity(id) {
  return id === 0 || id === 65534 ? id : 'other';
}

module.exports = { OUTPUT_FLAGS, OUTPUT_PATHS, SNAPSHOT_STAGES, record, integer, allowed, identity };
