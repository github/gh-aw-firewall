/* global module, require */
'use strict';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { OUTPUT_FLAGS, record, integer, allowed } = require('./shared');

const STATUSES = ['captured', 'missing', 'unsafe', 'oversized', 'invalid', 'read-failed'];
const STAGES = [
  'started', 'storage-complete', 'cleanup-started', 'cleanup-complete',
  'output-write-started', 'output-write-complete', 'output-check-failed', 'output-verified',
];
const FLAGS = [...OUTPUT_FLAGS, 'enospcObserved', 'probeFilesRemoved',
  'directMatchesExpected', 'aliasMatchesExpected'];
const OPERATIONS = ['link-lstat', 'link-readlink', 'direct-stat', 'alias-stat',
  ...['direct', 'alias'].flatMap(id => ['open', 'read', 'close'].map(op => `${id}-${op}`))];

function projectMilestones(items) {
  if (!Array.isArray(items) || items.length === 0 || items.length > 16) return undefined;
  const milestones = [];
  for (const item of items) {
    const source = record(item);
    if (!source || !allowed(source.stage, STAGES)
        || FLAGS.some(key => source[key] !== undefined && typeof source[key] !== 'boolean')
        || (source.operation !== undefined && !allowed(source.operation, OPERATIONS))
        || (source.errno !== undefined && (!integer(source.errno) || source.errno > 4095))) return undefined;
    const milestone = { stage: source.stage };
    for (const key of FLAGS) {
      if (typeof source[key] === 'boolean') milestone[key] = source[key];
    }
    if (source.operation !== undefined) milestone.operation = source.operation;
    if (source.errno !== undefined) milestone.errno = source.errno;
    milestones.push(milestone);
  }
  return milestones;
}

function projectStorageProbe(value, result) {
  if (!allowed(value.status, STATUSES)) return false;
  const milestones = value.status === 'captured' ? projectMilestones(value.milestones) : [];
  result.storageProbe = { status: milestones ? value.status : 'invalid', milestones: milestones ?? [] };
  return true;
}

module.exports = { projectStorageProbe };
