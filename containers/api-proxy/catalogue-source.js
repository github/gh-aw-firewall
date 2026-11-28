'use strict';

const https = require('node:https');
const { buildSnapshot, validateSnapshot } = require('./catalogue-contract/publication.v2.cjs');
const { json, digest, isCommit, readPointer, channelPath } = require('./catalogue-contract/publication-contract.cjs');

const ROOT = 'https://api.github.com/repos/github/gh-aw-firewall';
const MAX_BYTES = 8 * 1024 * 1024;

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function parse(bytes) {
  if (Buffer.byteLength(bytes) > MAX_BYTES) fail('catalogue_oversize');
  return JSON.parse(bytes);
}

// No redirects, ambient credentials, decompression, or direct retry on proxy failure.
function getBytes(url, { signal, timeoutMs = 5000 } = {}) {
  const { proxyAgent } = require('./http-client');
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.hash) {
      reject(new Error('catalogue_source_invalid'));
      return;
    }
    const request = https.get(parsed, {
      agent: proxyAgent, signal,
      headers: { Accept: 'application/vnd.github.raw+json', 'User-Agent': 'awf-catalogue-v1' },
    }, response => {
      if (response.statusCode !== 200 || response.headers['content-encoding'] ||
          Number(response.headers['content-length']) > MAX_BYTES) {
        response.destroy();
        reject(new Error(`catalogue_http_${response.statusCode}`));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > MAX_BYTES) {
          response.destroy(new Error('catalogue_oversize'));
        } else {
          chunks.push(chunk);
        }
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
      response.on('aborted', () => reject(new Error('catalogue_response_aborted')));
    });
    const timer = setTimeout(() => request.destroy(new Error('catalogue_timeout')), timeoutMs);
    request.on('close', () => clearTimeout(timer));
    request.on('error', reject);
  });
}

async function fetchBytes(url, { read, signal, timeoutMs }) {
  const bytes = await read(url, { signal, timeoutMs });
  if (Buffer.byteLength(bytes) > MAX_BYTES) fail('catalogue_oversize');
  return bytes;
}

const api = async (suffix, request) => parse(await fetchBytes(`${ROOT}${suffix}`, request));

async function ancestor(base, head, request) {
  if (!isCommit(base) || !isCommit(head)) fail('catalogue_commit_invalid');
  if (base === head) return;
  const comparison = await api(`/compare/${base}...${head}?per_page=1`, request);
  if (!['ahead', 'identical'].includes(comparison.status) ||
      comparison.merge_base_commit?.sha !== base) fail('catalogue_source_regression');
}

async function reviewed(commit, version, request) {
  if (!isCommit(commit)) fail('catalogue_commit_invalid');
  const metadata = await api(`/git/commits/${commit}`, request);
  if (metadata.sha !== commit || !metadata.committer?.date) fail('catalogue_commit_invalid');
  const catalogue = parse(await fetchBytes(`${ROOT}/contents/shared/model-information/catalog.generated.json?ref=${commit}`, request));
  return buildSnapshot(catalogue, commit, metadata.committer.date, version);
}

async function preservesAcceptedSource(head, getAcceptedSource, request) {
  if (!getAcceptedSource() || getAcceptedSource() === head) return;
  // Keep private cache bytes local. Only the network-authenticated candidate
  // selects the history query; compare its reachable commits to the cache here.
  for (let page = 1; page <= 10; page++) {
    const commits = await api(`/commits?sha=${head}&per_page=100&page=${page}`, request);
    if (!Array.isArray(commits)) fail('catalogue_commit_invalid');
    if (commits.some(commit => commit.sha === getAcceptedSource())) return;
    if (commits.length < 100) fail('catalogue_source_regression');
  }
  fail('catalogue_source_history_unavailable');
}

async function githubCandidate(getAcceptedSource, request) {
  const ref = await api('/git/ref/heads/catalogue-data', request);
  const dataCommit = ref.object?.sha;
  if (ref.ref !== 'refs/heads/catalogue-data' || ref.object?.type !== 'commit' ||
      !isCommit(dataCommit)) fail('catalogue_ref_invalid');
  let version = 2;
  let pointerBytes;
  try {
    pointerBytes = await fetchBytes(`${ROOT}/contents/${channelPath(version)}?ref=${dataCommit}`, request);
  } catch (error) {
    if (error.message !== 'catalogue_http_404') throw error;
    version = 1;
    pointerBytes = await fetchBytes(`${ROOT}/contents/${channelPath(version)}?ref=${dataCommit}`, request);
  }
  const pointer = readPointer(pointerBytes, version);
  const snapshotBytes = await fetchBytes(`${ROOT}/contents/${pointer.snapshot}?ref=${dataCommit}`, request);
  const snapshot = validateSnapshot(snapshotBytes);
  if (snapshot.schemaVersion !== version ||
      digest(snapshotBytes) !== pointer.sha256 || snapshot.revision !== pointer.revision) {
    fail('catalogue_digest_invalid');
  }
  const main = await api('/git/ref/heads/main', request);
  if (main.ref !== 'refs/heads/main' || main.object?.type !== 'commit') fail('catalogue_ref_invalid');
  await ancestor(pointer.sourceCommit, main.object?.sha, request);
  await ancestor(snapshot.sourceCommit, pointer.sourceCommit, request);
  await preservesAcceptedSource(pointer.sourceCommit, getAcceptedSource, request);
  // Authenticate all envelope bytes against the original reviewed source, including rollback time.
  const original = await reviewed(snapshot.sourceCommit, version, request);
  if (original !== snapshotBytes.toString()) fail('catalogue_reviewed_bytes_mismatch');
  const current = snapshot.sourceCommit === pointer.sourceCommit ? original : await reviewed(pointer.sourceCommit, version, request);
  if (JSON.parse(current).revision !== snapshot.revision) fail('catalogue_reviewed_revision_mismatch');
  return { snapshot: snapshotBytes.toString(), pointer, dataCommit };
}

function createCatalogueSource({ source, timeoutMs }, { getBytes: read = getBytes } = {}) {
  return async ({ signal, getAcceptedSource = () => null }) => {
    const request = { read, signal, timeoutMs };
    return source === 'github' ? githubCandidate(getAcceptedSource, request)
      : { snapshot: json(parse(await fetchBytes(source, request))) };
  };
}

module.exports = { createCatalogueSource, getBytes, parse, MAX_BYTES };
