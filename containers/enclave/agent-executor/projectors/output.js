/* global module, require */
'use strict';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { OUTPUT_FLAGS, OUTPUT_PATHS, SNAPSHOT_STAGES, record, integer, allowed, identity } = require('./shared');

const SIZES = ['empty', 'within-limit', 'oversized'];

function projectOutputVerification(value, result) {
  if (!allowed(value.stage, SNAPSHOT_STAGES)) return false;
  const verification = { stage: value.stage };
  for (const key of [...OUTPUT_FLAGS, 'contentsMatch']) {
    if (typeof value[key] === 'boolean') verification[key] = value[key];
  }
  for (const key of ['directState', 'aliasState']) {
    if (allowed(value[key], [...SIZES, 'unavailable'])) verification[key] = value[key];
  }
  result.outputVerification = (result.outputVerification ?? []).filter(item => item.stage !== value.stage);
  result.outputVerification.push(verification);
  return true;
}

function projectOutputNormalization(value, result) {
  if (!allowed(value.inputState, SIZES) || !allowed(value.stdoutState, ['empty', 'present'])) return false;
  result.normalization = { inputState: value.inputState, stdoutState: value.stdoutState };
  return true;
}

function projectOutputSnapshot(value, result) {
  if (!allowed(value.stage, SNAPSHOT_STAGES) || !Array.isArray(value.paths)) return false;
  const paths = [];
  for (const id of OUTPUT_PATHS) {
    const source = value.paths.map(record).find(item => item?.path === id);
    if (!source || !allowed(source.type, ['file', 'directory', 'symlink', 'other', 'unavailable'])) continue;
    const metadata = { path: id, type: source.type };
    if (source.type !== 'unavailable') {
      metadata.uid = identity(source.uid);
      metadata.gid = identity(source.gid);
      if (integer(source.mode) && source.mode <= 0o7777) metadata.mode = source.mode;
      for (const key of ['readable', 'writable', 'executable']) {
        if (typeof source[key] === 'boolean') metadata[key] = source[key];
      }
      if (id === 'output-file' && allowed(source.size, SIZES)) metadata.size = source.size;
    }
    paths.push(metadata);
  }
  result.output = { stage: value.stage, uid: identity(value.uid), gid: identity(value.gid), paths };
  return true;
}

module.exports = { projectOutputVerification, projectOutputNormalization, projectOutputSnapshot };
