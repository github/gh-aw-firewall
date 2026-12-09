'use strict';

const { parseBodyAsObject } = require('./body-utils');
const { applyBodyEffort, extractQueryEffort, splitModelParameters } = require('./model-parameters');

function candidateEffort(entry) {
  return entry && extractQueryEffort(splitModelParameters(entry.model).parameterSuffix) === null
    ? (entry.effort ?? null)
    : undefined;
}

function applyCandidateEffortToBuffer(rawBody, protocol, entry) {
  const effort = candidateEffort(entry);
  if (effort === undefined) return rawBody;
  const obj = parseBodyAsObject(rawBody);
  if (!obj) return rawBody;
  applyBodyEffort(obj, protocol, effort);
  return Buffer.from(JSON.stringify(obj), 'utf8');
}

function rebuildModelBody(parsed, model, protocol, effort) {
  const nextParsed = { ...parsed, model };
  if (effort !== undefined) applyBodyEffort(nextParsed, protocol, effort);
  return Buffer.from(JSON.stringify(nextParsed), 'utf8');
}

module.exports = { applyCandidateEffortToBuffer, candidateEffort, rebuildModelBody };
