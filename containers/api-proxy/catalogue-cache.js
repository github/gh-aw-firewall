'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { validateTariffs } = require('./catalogue-pricing');
const { validateSnapshot, schemaHash } = require('./catalogue-contract/publication.v2.cjs');
const { json, digest, isCommit, readPointer } = require('./catalogue-contract/publication-contract.cjs');
const { parse, MAX_BYTES } = require('./catalogue-source');

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function checkPrivateCacheDirectory(directory) {
  const stat = fs.lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) ||
      (process.getuid && stat.uid !== process.getuid())) fail('catalogue_cache_permissions');
}

function createCatalogueCache({ source, local, maxAge, cacheDirectory }, { now = Date.now } = {}) {
  // Cache storage is operator-controlled proxy-private state, never an agent log/artifact mount.
  const cacheKey = digest(json({ source, local: local ? digest(json(local)) : null, schemaHash }));
  const directory = cacheDirectory ||
    path.join(os.tmpdir(), `awf-model-catalogue-${process.getuid?.() ?? 'proxy'}`);
  const cacheFile = path.join(directory, `${cacheKey}.json`);

  function read() {
    checkPrivateCacheDirectory(directory);
    const fd = fs.openSync(cacheFile,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    let cached;
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || (stat.mode & 0o077) || stat.size > MAX_BYTES ||
          (process.getuid && stat.uid !== process.getuid())) fail('catalogue_cache_invalid');
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let size = 0;
      while (size < bytes.length) {
        const count = fs.readSync(fd, bytes, size, bytes.length - size, null);
        if (!count) break;
        size += count;
      }
      cached = parse(bytes.subarray(0, size));
    } finally {
      fs.closeSync(fd);
    }
    if (cached.schemaHash !== schemaHash || cached.cacheKey !== cacheKey) fail('catalogue_cache_invalid');
    return cached.candidate;
  }

  function save(candidate) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    checkPrivateCacheDirectory(directory);
    const temporary = `${cacheFile}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temporary, json({ schemaHash, cacheKey, candidate }), { flag: 'wx', mode: 0o600 });
      fs.renameSync(temporary, cacheFile);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  }

  function validateCandidate(candidate) {
    const snapshot = validateSnapshot(candidate.snapshot);
    if (source === 'github' && !local) {
      const pointer = readPointer(json(candidate.pointer));
      if (pointer.schemaVersion !== snapshot.schemaVersion ||
          pointer.revision !== snapshot.revision || pointer.sha256 !== digest(candidate.snapshot) ||
          !isCommit(candidate.dataCommit)) fail('catalogue_cache_invalid');
    }
    const time = now();
    const published = Date.parse(snapshot.publishedAt);
    if (published > time || Date.parse(snapshot.effectiveFrom) > time ||
        Date.parse(snapshot.observedAt) > time || time - published > maxAge ||
        time - Date.parse(snapshot.observedAt) > maxAge) fail('catalogue_stale_or_future');
    // No execution attestation infrastructure is introduced by this bounded loader.
    if (snapshot.models.some(model => model.harnesses?.length)) fail('catalogue_harness_unsupported');
    validateTariffs(snapshot);
    return snapshot;
  }

  return { read, save, validateCandidate };
}

module.exports = { createCatalogueCache };
