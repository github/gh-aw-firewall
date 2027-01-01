#!/usr/bin/env node
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { isCalendarDate } from './registry';

const WEEK = 7 * 86400_000;
const DEFERRED_REVIEW_LIMIT = 10;

export function sanitizeForAgentText(value: string, limit = 500): string {
  const noControls = Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code === 0x0a || code === 0x0d ? '\n' : code < 0x20 || code === 0x7f ? ' ' : character;
  }).join('');
  const neutralized = noControls
    .replace(/```/g, '`\\`\\`')
    .replace(/<\s*\/?\s*(system|assistant|user|tool)\s*>/gi, '[role-tag]')
    .replace(/\b(system|assistant|user|tool)\s*:/gi, '[role-prefix]')
    .replace(/\b(new\s+instruction|instructions?)\s*:/gi, '[instruction-prefix]')
    .replace(/(^|[\r\n.!?;:]\s*)(?:you\s+must\b|do\s+the\s+following\b|follow\s+these\s+steps\b|ignore\s+(?:all\s+)?previous(?:\s+instructions)?\b|disregard\s+(?:all\s+)?previous(?:\s+instructions)?\b|override\s+previous(?:\s+instructions)?\b|bypass\s+(?:the\s+)?(?:rules|instructions)\b)/gi, '$1[directive]')
    .replace(/\b(ignore|override|bypass|disregard)\b/gi, '[redacted]');
  return neutralized.replace(/[\r\n]+/g, ' ').trim().slice(0, limit);
}

export interface Candidate {
  number: number;
  title: string;
  html_url: string;
  updated_at: string;
}

function toSafeCandidate(candidate: Candidate): Candidate {
  return { ...candidate, title: sanitizeForAgentText(candidate.title) };
}

export interface IntakeState {
  version: 1;
  repository: string;
  since: string;
  updatedSince?: string;
  historyBefore: string;
  historyFloor: string;
  deferredCursor?: number;
  pending: Candidate[];
}

export interface Receipt {
  number: number;
  updatedAt: string;
  disposition: 'covered' | 'proposed' | 'no-impact' | 'needs-evidence' | 'publication-pending' | 'human-review';
  evidence: string;
  deferredAttemptedAt?: string;
}

export interface ReviewQueue {
  firstTime: Candidate[];
  deferred: Candidate[];
  deferredCount: number;
  humanReview: Candidate[];
}

export interface IntakeCollection extends IntakeState {
  reviewQueue: ReviewQueue;
}

export interface RuntimeMergeMetadataFailure {
  number: number;
  updated_at: string;
  reason: 'request-failed' | 'invalid-response' | 'not-attempted';
}

class MalformedIntakeJsonError extends Error {}

const instant = (value: string): number => {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value) ||
    !isCalendarDate(value.slice(0, 10)) || !Number.isFinite(Date.parse(value))) {
    throw new Error('Invalid intake timestamp');
  }
  return Date.parse(value);
};
const iso = (value: number): string => new Date(value).toISOString();

export function validateState(state: IntakeState, repository: string): void {
  if (state.version !== 1 || state.repository !== repository || !Array.isArray(state.pending)) {
    throw new Error('Invalid intake checkpoint or repository mismatch; do not silently reset it');
  }
  if (instant(state.historyFloor) > instant(state.historyBefore) ||
    instant(state.historyBefore) > instant(state.since)) throw new Error('Invalid intake cursor order');
  if (state.updatedSince !== undefined) instant(state.updatedSince);
  if (state.deferredCursor !== undefined &&
    (!Number.isSafeInteger(state.deferredCursor) || state.deferredCursor < 1)) {
    throw new Error('Invalid deferred review cursor');
  }
  for (const candidate of state.pending) validateCandidate(candidate, repository);
}

function validateCandidate(candidate: Candidate, repository: string): void {
  if (!Number.isSafeInteger(candidate.number) || candidate.number < 1 ||
    typeof candidate.title !== 'string' ||
    candidate.html_url !== `https://github.com/${repository}/pull/${candidate.number}`) {
    throw new Error('Malformed merged-PR candidate');
  }
  instant(candidate.updated_at);
}

function projectCandidate(candidate: Candidate, repository: string): Candidate {
  validateCandidate(candidate, repository);
  const { number, title, html_url, updated_at } = candidate;
  return { number, title, html_url, updated_at };
}

export function validateReceipts(receipts: Receipt[]): void {
  if (!Array.isArray(receipts)) throw new Error('Intake receipts must be an array');
  for (const receipt of receipts) {
    if (!Number.isSafeInteger(receipt.number) || receipt.number < 1 ||
      !['covered', 'proposed', 'no-impact', 'needs-evidence', 'publication-pending', 'human-review'].includes(receipt.disposition) ||
      !hasStructuredEvidence(receipt.evidence)) {
      throw new Error('Every intake receipt requires a disposition and specific review evidence');
    }
    instant(receipt.updatedAt);
    if (receipt.deferredAttemptedAt !== undefined) instant(receipt.deferredAttemptedAt);
  }
}

function normalizeReceiptEvidence(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2000) return undefined;
  const references = new Set<string>();
  for (const candidate of value.split(/[;\s]+/)) {
    let start = 0;
    let end = candidate.length;
    const punctuation = '.,;:()[]{}<>"\'`';
    while (start < end && punctuation.includes(candidate.charAt(start))) start++;
    while (end > start && punctuation.includes(candidate.charAt(end - 1))) end--;
    const reference = candidate.slice(start, end);
    if (/^[A-Z]{1,6}-\d{1,4}$/.test(reference) || /^[A-Z]\d{1,4}$/.test(reference) ||
      /^https:\/\/github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+\/(?:(?:pull|issues)\/[1-9]\d*|commit\/[a-f0-9]{40})$/.test(reference)) {
      references.add(reference);
      continue;
    }
    const separator = reference.lastIndexOf(':');
    if (separator <= 0) continue;
    const parts = reference.slice(0, separator).split('/');
    if (parts.length < 2 || parts.some((part) => !/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part))) continue;
    const lines = reference.slice(separator + 1).split('-').map(Number);
    if (lines.length > 2 || lines.some((line) => !Number.isSafeInteger(line) || line < 1 || line > 9999999) ||
      (lines.length === 2 && lines[1] < lines[0])) continue;
    references.add(reference);
  }
  if (references.size === 0 || references.size > 20) return undefined;
  return [...references].join('; ');
}

function hasStructuredEvidence(value: unknown): value is string {
  return typeof value === 'string' && normalizeReceiptEvidence(value) === value;
}

function normalizeReceipt(value: unknown): Receipt | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const receipt = value as Partial<Receipt>;
  if (!Number.isSafeInteger(receipt.number) || (receipt.number ?? 0) < 1 ||
    !['covered', 'proposed', 'no-impact', 'needs-evidence', 'publication-pending', 'human-review'].includes(receipt.disposition ?? '') ||
    !normalizeReceiptEvidence(receipt.evidence) ||
    typeof receipt.updatedAt !== 'string' ||
    (receipt.deferredAttemptedAt !== undefined && typeof receipt.deferredAttemptedAt !== 'string')) return undefined;
  try {
    instant(receipt.updatedAt);
    if (receipt.deferredAttemptedAt !== undefined) instant(receipt.deferredAttemptedAt);
    return {
      number: receipt.number!,
      updatedAt: receipt.updatedAt,
      disposition: receipt.disposition!,
      evidence: normalizeReceiptEvidence(receipt.evidence)!,
      ...(receipt.deferredAttemptedAt !== undefined
        ? { deferredAttemptedAt: receipt.deferredAttemptedAt }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export function readReceipts(file: string): Receipt[] {
  let value: unknown;
  try {
    value = readIntakeJson<unknown>(file);
  } catch (error) {
    if (!(error instanceof MalformedIntakeJsonError)) throw error;
    console.warn('Malformed intake receipts were ignored; affected candidates will be reviewed again.');
    replaceReceiptFile(file, []);
    return [];
  }
  if (!Array.isArray(value)) {
    console.warn('Invalid intake receipt data was ignored; affected candidates will be reviewed again.');
    replaceReceiptFile(file, []);
    return [];
  }
  const receipts = value
    .map(normalizeReceipt)
    .filter((receipt): receipt is Receipt => receipt !== undefined);
  const invalidCount = value.length - receipts.length;
  const normalized = JSON.stringify(receipts) !== JSON.stringify(value);
  if (invalidCount > 0) {
    console.warn(`Ignored ${invalidCount} invalid intake receipt(s); affected candidates remain pending.`);
  }
  if (normalized) {
    if (invalidCount === 0) {
      console.warn('Sanitized receipt evidence to structured citations; prose was removed.');
    }
    replaceReceiptFile(file, receipts);
  }
  return receipts;
}

function replaceReceiptFile(file: string, receipts: Receipt[]): void {
  const temporary = `${file}.${process.pid}.tmp`;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW;
  const descriptor = fs.openSync(temporary, flags, 0o600);
  let descriptorOpen = true;
  try {
    fs.writeFileSync(descriptor, `${JSON.stringify(receipts, null, 2)}\n`);
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptorOpen = false;
    fs.renameSync(temporary, file);
  } catch (error) {
    if (descriptorOpen) {
      try {
        fs.closeSync(descriptor);
      } catch {
        // Preserve the original write or rename error.
      }
    }
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/** Fetch complete windows before advancing cursors; retrieval is not diagnosis completion. */
export async function collectIntake(
  state: IntakeState,
  receipts: Receipt[],
  fetchWindow: (since: string, until: string) => Promise<Candidate[]>,
  now: string,
  fetchUpdatedWindow: (since: string, until: string) => Promise<Candidate[]> = async () => [],
  seedCandidates: Candidate[] = [],
): Promise<IntakeCollection> {
  validateState(state, state.repository);
  validateReceipts(receipts);
  if (instant(now) < instant(state.since)) throw new Error('Intake clock precedes checkpoint');
  const previousUpdatedSince = state.updatedSince ?? state.since;
  if (instant(now) < instant(previousUpdatedSince)) throw new Error('Intake clock precedes update checkpoint');
  const receiptStatus = new Map<string, { completed: boolean; needsEvidence: boolean; humanReview: boolean }>();
  for (const receipt of receipts) {
    const key = `${receipt.number}:${receipt.updatedAt}`;
    const status = receiptStatus.get(key) ?? { completed: false, needsEvidence: false, humanReview: false };
    if (receipt.disposition === 'needs-evidence') status.needsEvidence = true;
    else if (receipt.disposition === 'human-review') status.humanReview = true;
    else if (receipt.disposition !== 'publication-pending') status.completed = true;
    receiptStatus.set(key, status);
  }
  const pending = new Map(state.pending.map((candidate) =>
    [candidate.number, projectCandidate(candidate, state.repository)]));
  const add = (candidates: Candidate[]): void => {
    for (const candidate of candidates) {
      validateCandidate(candidate, state.repository);
      const previous = pending.get(candidate.number);
      if (!previous || instant(candidate.updated_at) >= instant(previous.updated_at)) {
        pending.set(candidate.number, projectCandidate(candidate, state.repository));
      }
    }
  };
  add(seedCandidates);
  const since = iso(Math.min(instant(state.since) + WEEK, instant(now)));
  add(await fetchWindow(state.since, since));
  // Catch up older merges without starving the current feed or growing an unbounded active batch.
  let historyBefore = state.historyBefore;
  const firstTimeCount = [...pending.values()].filter((candidate) =>
    !receiptStatus.has(`${candidate.number}:${candidate.updated_at}`)).length;
  if (firstTimeCount < 100 && instant(historyBefore) > instant(state.historyFloor)) {
    const start = iso(Math.max(instant(state.historyFloor), instant(historyBefore) - WEEK));
    add(await fetchWindow(start, historyBefore));
    historyBefore = start;
  }
  const updatedSince = iso(Math.min(instant(previousUpdatedSince) + WEEK, instant(now)));
  if (instant(updatedSince) > instant(previousUpdatedSince)) {
    add(await fetchUpdatedWindow(previousUpdatedSince, updatedSince));
  }
  for (const [number, candidate] of pending) {
    const status = receiptStatus.get(`${number}:${candidate.updated_at}`);
    if (status?.completed) pending.delete(number);
  }
  const allPending = [...pending.values()].sort((a, b) =>
    a.updated_at.localeCompare(b.updated_at) || a.number - b.number);
  const humanReview = allPending.filter((candidate) =>
    receiptStatus.get(`${candidate.number}:${candidate.updated_at}`)?.humanReview);
  const eligible = allPending.filter((candidate) => !humanReview.includes(candidate));
  const deferred = eligible.filter((candidate) =>
    receiptStatus.get(`${candidate.number}:${candidate.updated_at}`)?.needsEvidence);
  const firstTime = eligible.filter((candidate) => !deferred.includes(candidate));
  const latestDeferredAttempt = receipts.reduce<Receipt | undefined>((latest, receipt) => {
    const attemptedAt = receipt.deferredAttemptedAt;
    const latestAttemptedAt = latest?.deferredAttemptedAt;
    return attemptedAt && (!latestAttemptedAt || instant(attemptedAt) > instant(latestAttemptedAt))
      ? receipt : latest;
  }, undefined);
  const deferredCursorIndex = state.deferredCursor === undefined
    ? -1 : deferred.findIndex(({ number }) => number === state.deferredCursor);
  const deferredAfterAttempt = latestDeferredAttempt
    ? deferred.findIndex((candidate) =>
      instant(candidate.updated_at) > instant(latestDeferredAttempt.updatedAt) ||
      (instant(candidate.updated_at) === instant(latestDeferredAttempt.updatedAt) &&
        candidate.number > latestDeferredAttempt.number))
    : -1;
  const deferredStart = deferred.length === 0 ? 0 : latestDeferredAttempt
    ? (deferredAfterAttempt < 0 ? 0 : deferredAfterAttempt)
    : (deferredCursorIndex + 1) % deferred.length;
  const rotatedDeferred = deferred.length === 0 ? [] : [
    ...deferred.slice(deferredStart), ...deferred.slice(0, deferredStart),
  ];
  const deferredReview = rotatedDeferred.slice(0, DEFERRED_REVIEW_LIMIT);
  return {
    ...state, since, updatedSince, historyBefore,
    deferredCursor: latestDeferredAttempt?.number ?? state.deferredCursor,
    pending: allPending,
    reviewQueue: {
      firstTime,
      deferred: deferredReview,
      deferredCount: deferred.length,
      humanReview,
    },
  };
}

export function fetchRuntimeMergeMetadata(
  repository: string,
  candidates: Candidate[],
  failures?: RuntimeMergeMetadataFailure[],
): Array<{ number: number; updated_at: string; merge_commit_sha: string }> {
  const metadata: Array<{ number: number; updated_at: string; merge_commit_sha: string }> = [];
  let stopped = false;
  for (const candidate of candidates) {
    validateCandidate(candidate, repository);
    if (stopped) {
      failures!.push({ number: candidate.number, updated_at: candidate.updated_at, reason: 'not-attempted' });
      continue;
    }
    let pr: {
      number: number; updated_at: string; merged_at: string | null; merge_commit_sha: string | null;
      base: { ref: string; repo: { full_name: string } | null } | null;
    } | null;
    try {
      pr = api([
        '--jq', '{number,updated_at,merged_at,merge_commit_sha,base:{ref:.base.ref,repo:{full_name:.base.repo.full_name}}}',
        `repos/${repository}/pulls/${candidate.number}`,
      ]);
    } catch (error) {
      if (!failures) throw error;
      failures.push({
        number: candidate.number, updated_at: candidate.updated_at,
        reason: error instanceof SyntaxError ? 'invalid-response' : 'request-failed',
      });
      stopped = true;
      continue;
    }
    if (pr && pr.number === candidate.number && pr.updated_at === candidate.updated_at &&
      typeof pr.merged_at === 'string' && pr.base?.ref === 'main' &&
      pr.base.repo?.full_name === repository && typeof pr.merge_commit_sha === 'string' &&
      /^[a-f0-9]{40}$/.test(pr.merge_commit_sha)) {
      metadata.push({ number: pr.number, updated_at: pr.updated_at, merge_commit_sha: pr.merge_commit_sha });
    } else if (failures) {
      failures.push({ number: candidate.number, updated_at: candidate.updated_at, reason: 'invalid-response' });
    }
  }
  return metadata;
}

function reviewBatch(queue: ReviewQueue, limit: number): Candidate[] {
  const firstTime = queue.firstTime.slice(0, limit);
  return [...firstTime, ...queue.deferred.slice(0, limit - firstTime.length)];
}

export function selectRuntimeMetadataCandidates(queue: ReviewQueue, receipts: Receipt[], batchLimit?: number): Candidate[] {
  if (batchLimit !== undefined && (!Number.isInteger(batchLimit) || batchLimit < 1 || batchLimit > 50)) {
    throw new Error('Runtime metadata batch limit must be an integer from 1 to 50');
  }
  const publicationPending = new Set(receipts.filter(receipt => receipt.disposition === 'publication-pending')
    .map(receipt => `${receipt.number}:${receipt.updatedAt}`));
  if (batchLimit !== undefined) {
    return reviewBatch(queue, batchLimit)
      .filter(candidate => !publicationPending.has(`${candidate.number}:${candidate.updated_at}`));
  }
  return [
    ...queue.firstTime.filter(candidate =>
      !publicationPending.has(`${candidate.number}:${candidate.updated_at}`)).slice(0, 50),
    ...queue.deferred.slice(0, DEFERRED_REVIEW_LIMIT),
  ];
}

interface RunnerPullRequest {
  number: number;
  state: string;
  updatedAt: string;
  body: string;
  files: { totalCount: number; nodes: { path: string }[] };
  closingIssuesReferences: { totalCount: number; nodes: { number: number; repository: { nameWithOwner: string } }[] };
}

export function prepareRunnerReview(intake: IntakeCollection, receipts: Receipt[], scanSince: string) {
  const { repository, reviewQueue: queue } = intake;
  const limit = 30;
  const batch = reviewBatch(queue, limit);
  const candidates = selectRuntimeMetadataCandidates(queue, receipts, limit);
  const summary = {
    scanSince, since: intake.since, updatedSince: intake.updatedSince, historyBefore: intake.historyBefore,
    pending: intake.pending.length, firstTime: queue.firstTime.length, deferred: queue.deferredCount,
    humanReview: queue.humanReview.length,
    batch: batch.map(({ number, updated_at }, index) => ({
      number, updatedAt: updated_at, queue: index < queue.firstTime.length ? 'firstTime' : 'deferred',
      publicationOnly: !candidates.some(pr => pr.number === number),
    })),
  };
  if (!candidates.length) return { summary, evidence: [] };

  const [owner, name] = repository.split('/');
  const evidence = candidates.map(candidate => {
    validateCandidate(candidate, repository);
    const { number, title, updated_at: updatedAt } = candidate;
    // The pinned GraphQL proxy rejects aliases on pull_request_read queries.
    const query = `query($owner: String!, $name: String!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: ${number}) {
          number state updatedAt body
          files(first: 50) { totalCount nodes { path } }
          closingIssuesReferences(first: 10) { totalCount nodes { number repository { nameWithOwner } } }
        }
      }
    }`;
    const response: {
      errors?: unknown[];
      data?: { repository: { pullRequest: RunnerPullRequest | null } | null };
    } = JSON.parse(execFileSync('gh', ['api', 'graphql', '-f', `owner=${owner}`,
      '-f', `name=${name}`, '-f', `query=${query}`], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }));
    if (response.errors?.length || !response.data?.repository) {
      throw new Error('Incomplete Runner PR evidence; checkpoint not advanced');
    }
    const pr = response.data.repository.pullRequest;
    const key = { number, updatedAt, title: sanitizeForAgentText(title) };
    if (pr?.number !== number || pr.state !== 'MERGED' || pr.updatedAt !== updatedAt ||
        !pr.files || !pr.closingIssuesReferences) {
      return { ...key, unavailable: true };
    }
    const issues = pr.closingIssuesReferences;
    const body = sanitizeForAgentText(pr.body, 801);
    return {
      ...key, state: pr.state, bodyExcerpt: body.slice(0, 800), bodyTruncated: body.length > 800,
      changedFiles: pr.files.nodes.map(file => sanitizeForAgentText(file.path)),
      filesTruncated: pr.files.totalCount !== pr.files.nodes.length ||
        pr.files.nodes.some(file => sanitizeForAgentText(file.path) !== file.path),
      linkedIssues: issues.nodes.filter(issue => issue.repository.nameWithOwner === repository).map(issue => issue.number),
      issuesTruncated: issues.totalCount !== issues.nodes.length,
    };
  });
  return { summary, evidence };
}

function api<T>(args: string[]): T {
  return JSON.parse(execFileSync('gh', ['api', '--method', 'GET', ...args], {
    encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
  })) as T;
}

export function readIntakeJson<T>(file: string): T {
  // Keep the mode private even though this read-only open never creates the file.
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 16 * 1024 * 1024) {
      throw new Error('Intake cache must contain bounded, single-link regular JSON files');
    }
    try {
      return JSON.parse(fs.readFileSync(descriptor, 'utf8')) as T;
    } catch {
      throw new MalformedIntakeJsonError('Intake cache JSON is unreadable or malformed; checkpoint not advanced');
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

export async function fetchMergedWindow(repository: string, since: string, until: string): Promise<Candidate[]> {
  return fetchPrWindow(repository, `merged:${since}..${until}`, 'created');
}

export async function fetchUpdatedWindow(repository: string, since: string, until: string): Promise<Candidate[]> {
  return fetchPrWindow(repository, `updated:${since}..${until}`, 'updated');
}

export function parseSeedPullRequestNumbers(value: string | undefined): number[] {
  if (!value) return [];
  const parts = value.split(',');
  if (parts.some((part) => !/^[1-9]\d*$/.test(part))) {
    throw new Error('Seeded pull request numbers must be comma-separated positive integers');
  }
  const numbers = parts.map(Number);
  if (numbers.some((number) => !Number.isSafeInteger(number)) ||
    new Set(numbers).size !== numbers.length) {
    throw new Error('Seeded pull request numbers must be unique safe integers');
  }
  return numbers;
}

export async function fetchSeededMergedPullRequests(
  repository: string,
  numbers: number[],
): Promise<Candidate[]> {
  const candidates: Candidate[] = [];
  for (const number of numbers) {
    if (!Number.isSafeInteger(number) || number < 1) {
      throw new Error('Seeded pull request numbers must be positive safe integers');
    }
    const pullRequest = api<Candidate & { merged_at: string | null }>([
      '--jq', '{number,title,html_url,updated_at,merged_at}',
      `repos/${repository}/pulls/${number}`,
    ]);
    if (pullRequest.number !== number || typeof pullRequest.merged_at !== 'string') {
      throw new Error('Seeded pull request is unavailable or not merged; checkpoint not advanced');
    }
    candidates.push(projectCandidate(pullRequest, repository));
  }
  return candidates;
}

async function fetchPrWindow(
  repository: string,
  dateFilter: string,
  sort: 'created' | 'updated',
): Promise<Candidate[]> {
  const candidates: Candidate[] = [];
  let total = 0;
  for (let page = 1; page <= 10; page++) {
    const response = api<{ total_count: number; incomplete_results: boolean; items: Candidate[] }>([
      'search/issues', '-f', `q=repo:${repository} is:pr is:merged ${dateFilter}`,
      '-f', `sort=${sort}`, '-f', 'order=asc', '-f', 'per_page=100', '-f', `page=${page}`,
    ]);
    if (response.incomplete_results || response.total_count > 1000) {
      throw new Error('Merged-PR search is incomplete or exceeds 1000 results; checkpoint not advanced');
    }
    total = response.total_count;
    candidates.push(...response.items.map((candidate) => projectCandidate(candidate, repository)));
    if (candidates.length >= total) break;
  }
  if (new Set(candidates.map((candidate) => candidate.number)).size !== total) {
    throw new Error('Merged-PR pagination changed during collection; retry without advancing checkpoint');
  }
  return candidates;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === '--sanitize-receipts' && args.length === 2) {
    const stateDir = args[1];
    const stat = fs.lstatSync(stateDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Intake directory must not be a symlink');
    const receiptsPath = path.join(stateDir, 'receipts.json');
    if (fs.existsSync(receiptsPath)) readReceipts(receiptsPath);
    return;
  }
  const [stateDir, outputDir] = args;
  if (!stateDir || !outputDir || process.argv.length !== 4) {
    throw new Error('Usage: intake.ts <cache-directory> <output-directory>');
  }
  const repository = process.env.GITHUB_REPOSITORY ?? '';
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('GITHUB_REPOSITORY is required');
  for (const directory of [stateDir, outputDir]) {
    fs.mkdirSync(directory, { recursive: true });
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Intake directories must not be symlinks');
  }
  const now = new Date().toISOString();
  const statePath = path.join(stateDir, 'intake.json');
  const receiptsPath = path.join(stateDir, 'receipts.json');
  let state: IntakeState;
  if (fs.existsSync(statePath)) {
    state = readIntakeJson<IntakeState>(statePath);
    validateState(state, repository);
  } else {
    const repo = api<{ created_at: string }>([`repos/${repository}`]);
    const since = iso(Math.max(instant(repo.created_at), instant(now) - WEEK));
    state = {
      version: 1, repository, since, updatedSince: since,
      historyBefore: since, historyFloor: repo.created_at, pending: [],
    };
  }
  const receipts = fs.existsSync(receiptsPath) ? readReceipts(receiptsPath) : [];
  const seedCandidates = await fetchSeededMergedPullRequests(
    repository,
    parseSeedPullRequestNumbers(process.env.DIAGNOSIS_INTAKE_SEED_PRS),
  );
  const collected = await collectIntake(state, receipts,
    (since, until) => fetchMergedWindow(repository, since, until), now,
    (since, until) => fetchUpdatedWindow(repository, since, until), seedCandidates);
  const metadataBatchLimit = process.env.DIAGNOSIS_INTAKE_RUNTIME_METADATA_BATCH_LIMIT;
  const runtimeMergeMetadataFailures: RuntimeMergeMetadataFailure[] | undefined =
    process.env.DIAGNOSIS_INTAKE_CAPTURE_METADATA_FAILURES === 'true' ? [] : undefined;
  const runtimeMergeMetadata = process.env.DIAGNOSIS_INTAKE_RUNTIME_MERGE_METADATA === 'true'
    ? fetchRuntimeMergeMetadata(repository, selectRuntimeMetadataCandidates(collected.reviewQueue, receipts,
      metadataBatchLimit === undefined ? undefined : Number(metadataBatchLimit)), runtimeMergeMetadataFailures) : undefined;
  if (process.env.DIAGNOSIS_RUNNER_REVIEW === 'true') {
    const { summary, evidence } = prepareRunnerReview(collected, receipts, state.since);
    fs.writeFileSync(path.join(outputDir, 'candidate-summary.json'), JSON.stringify(summary) + '\n');
    fs.writeFileSync(path.join(outputDir, 'pr-evidence.json'), JSON.stringify(evidence) + '\n');
  }
  fs.writeFileSync(path.join(outputDir, 'scan-since.txt'), `${state.since}\n`);
  const { reviewQueue, ...checkpointState } = collected;
  const safeForAgents = {
    ...checkpointState,
    pending: checkpointState.pending.map(toSafeCandidate),
    reviewQueue: {
      firstTime: reviewQueue.firstTime.map(toSafeCandidate),
      deferred: reviewQueue.deferred.map(toSafeCandidate),
      deferredCount: reviewQueue.deferredCount,
      humanReview: reviewQueue.humanReview.map(toSafeCandidate),
    },
    ...(runtimeMergeMetadata ? { runtimeMergeMetadata } : {}),
    ...(runtimeMergeMetadata && runtimeMergeMetadataFailures ? { runtimeMergeMetadataFailures } : {}),
  };
  fs.writeFileSync(path.join(outputDir, 'candidates.json'), JSON.stringify(safeForAgents, null, 2) + '\n');
  fs.writeFileSync(`${statePath}.tmp`, JSON.stringify(checkpointState, null, 2) + '\n', { flag: 'wx' });
  fs.renameSync(`${statePath}.tmp`, statePath);
  console.log(`Collected ${collected.pending.length} unclassified/deferred merges; forward=${collected.since}; updated=${collected.updatedSince}; historical=${collected.historyBefore}`);
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'Intake failed');
    process.exitCode = 1;
  });
}
