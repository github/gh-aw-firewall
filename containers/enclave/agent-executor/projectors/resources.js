/* global module, require */
'use strict';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { SNAPSHOT_STAGES, record, integer, allowed } = require('./shared');

function projectResources(value, result) {
  if (!allowed(value.stage, SNAPSHOT_STAGES)) return false;
  const memory = {};
  const source = record(value.memory);
  for (const key of ['currentBytes', 'peakBytes', 'limitBytes']) {
    if (integer(source?.[key])) memory[key] = source[key];
  }
  const events = record(source?.events);
  for (const key of ['high', 'max', 'oom', 'oom_kill']) {
    if (integer(events?.[key])) memory[key] = events[key];
  }
  const filesystems = [];
  if (Array.isArray(value.filesystems)) {
    for (const id of ['agent-directory', 'temporary-directory', 'shared-memory']) {
      const filesystem = value.filesystems.map(record).find(item => item?.path === id);
      if (filesystem && integer(filesystem.capacityBytes) && integer(filesystem.availableBytes)) {
        filesystems.push({ path: id, capacityBytes: filesystem.capacityBytes, availableBytes: filesystem.availableBytes });
      }
    }
  }
  result.resources = { stage: value.stage, memory, filesystems };
  return true;
}

module.exports = { projectResources };
