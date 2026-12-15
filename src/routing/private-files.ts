import * as fs from 'fs';
import * as path from 'path';
import { TextDecoder } from 'util';
import { getSafeHostGid, getSafeHostUid } from '../host-identity';
import type { ModelRoutingConfig } from '../types/api-proxy-routing-options';

// Import the proxy-owned validators through their declaration file so the host and
// proxy keep one contract for staged routing inputs.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const routingContract = require('../../containers/api-proxy/routing-contract') as typeof import('../../containers/api-proxy/routing-contract');
const { MAX_SUBAGENTS_FILE_BYTES, validateConversation, validateSubagents } = routingContract;

const MAX_CONVERSATION_BYTES = 1_048_576;
// The proxy enforces the 16 KiB summary bound; the host only refuses to stage anything larger than this.
const MAX_ADAPTIVE_SUMMARY_BYTES = 32_768;

type PrivateRoutingJsonRead =
  | { status: 'present'; value: unknown; rawBytes: Buffer }
  | { status: 'missing' | 'open-error' | 'not-regular' | 'oversized' | 'short-read' | 'invalid-json' }
  | { status: 'read-error'; error: unknown };

export function readPrivateRoutingJson(
  filename: string,
  maxBytes: number,
  policy: 'stat-sized' | 'detect-growth',
): PrivateRoutingJsonRead {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      filename,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (fs.constants.O_NOFOLLOW ?? 0),
    );
  } catch (error) {
    return { status: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'open-error' };
  }
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1) return { status: 'not-regular' };
    if (stat.size > maxBytes) return { status: 'oversized' };

    const detectGrowth = policy === 'detect-growth';
    const buffer = Buffer.alloc(detectGrowth ? maxBytes + 1 : stat.size);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(descriptor, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (detectGrowth && length > maxBytes) return { status: 'oversized' };
    // The zero-filled tail of a short stat-sized result could never parse as JSON.
    if (!detectGrowth && length !== buffer.length) return { status: 'short-read' };

    const bytes = detectGrowth ? buffer.subarray(0, length) : buffer;
    try {
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      return { status: 'present', value, rawBytes: bytes };
    } catch {
      return { status: 'invalid-json' };
    }
  } catch (error) {
    return { status: 'read-error', error };
  } finally {
    fs.closeSync(descriptor);
  }
}

type StagedAdaptiveSummary =
  | { status: 'present'; summary: unknown }
  | { status: 'missing' }
  | { status: 'invalid' };

/**
 * Read gh-aw's evidence summary once, before the agent starts. Whether the summary is usable is
 * the proxy's decision; the host records only whether it found a parsable file.
 */
function readAdaptiveSummary(source: string): StagedAdaptiveSummary {
  const read = readPrivateRoutingJson(source, MAX_ADAPTIVE_SUMMARY_BYTES, 'detect-growth');
  if (read.status === 'present') return { status: 'present', summary: read.value };
  return { status: read.status === 'missing' ? 'missing' : 'invalid' };
}

function readValidatedPrivateRoutingJson<T>(
  source: string,
  maxBytes: number,
  label: string,
  validate: (value: unknown) => T,
): { value: T; rawBytes: Buffer } {
  const read = readPrivateRoutingJson(source, maxBytes, 'stat-sized');
  switch (read.status) {
    case 'missing':
    case 'open-error':
    case 'short-read':
      throw new Error(`The ${label} is unavailable`);
    case 'not-regular':
      throw new Error(`The ${label} must be a regular file`);
    case 'oversized':
      throw new Error(`The ${label} exceeds ${maxBytes} bytes`);
    case 'read-error':
      throw read.error;
    case 'present':
      try {
        return { value: validate(read.value), rawBytes: read.rawBytes };
      } catch {
        break;
      }
    case 'invalid-json':
      break;
  }
  throw new Error(`The ${label} is invalid`);
}

export function readPrivateConversation(source: string): unknown {
  return readValidatedPrivateRoutingJson(source, MAX_CONVERSATION_BYTES, 'routing conversation', validateConversation).value;
}

function readPrivateSubagents(source: string): { value: Record<string, { provider: 'copilot' | 'openai' | 'anthropic'; conversation: unknown }>; rawBytes: Buffer } {
  return readValidatedPrivateRoutingJson(source, MAX_SUBAGENTS_FILE_BYTES, 'routing sub-agents file', validateSubagents);
}

function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.chmodSync(dir, 0o700);
}

function chownToSafeIdentity(target: string): void {
  const uid = Number.parseInt(getSafeHostUid(), 10);
  const gid = Number.parseInt(getSafeHostGid(), 10);
  if (!Number.isInteger(uid) || !Number.isInteger(gid)) return;
  try {
    fs.chownSync(target, uid, gid);
  } catch {
    // Ownership repair is best-effort for non-root local runs. The proxy uses
    // the same safe identity, so directories created by that user already work.
  }
}

function writeBytesNoFollow(filename: string, content: string | Buffer): void {
  const descriptor = fs.openSync(
    filename,
    fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    if (typeof content === 'string') {
      fs.writeFileSync(descriptor, content, 'utf8');
    } else {
      fs.writeFileSync(descriptor, content);
    }
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

function writeJsonNoFollow(filename: string, value: unknown): void {
  writeBytesNoFollow(filename, `${JSON.stringify(value)}\n`);
}

export function stagePrivateRoutingFiles(root: string, routing: ModelRoutingConfig) {
  const { task, adaptiveSummaryFile, subagentsFile } = routing;
  const conversation = task === undefined ? undefined : readPrivateConversation(task.conversationFile);
  const subagents = subagentsFile === undefined ? undefined : readPrivateSubagents(subagentsFile);
  const inputDir = path.join(root, 'input');
  const outputDir = path.join(root, 'output');
  fs.rmSync(root, { recursive: true, force: true });
  ensurePrivateDir(root);
  ensurePrivateDir(inputDir);
  ensurePrivateDir(outputDir);
  for (const dir of [root, inputDir, outputDir]) chownToSafeIdentity(dir);

  const inputFile = conversation === undefined ? undefined : path.join(inputDir, 'conversation.json');
  const adaptiveInputFile = adaptiveSummaryFile === undefined ? undefined : path.join(inputDir, 'adaptive-summary.json');
  const subagentsInputFile = subagents === undefined ? undefined : path.join(inputDir, 'subagents.json');
  try {
    if (inputFile !== undefined) {
      writeJsonNoFollow(inputFile, conversation);
      chownToSafeIdentity(inputFile);
    }
    if (adaptiveInputFile !== undefined) {
      writeJsonNoFollow(adaptiveInputFile, readAdaptiveSummary(adaptiveSummaryFile!));
      chownToSafeIdentity(adaptiveInputFile);
    }
    if (subagentsInputFile !== undefined) {
      // Stage the exact validated bytes so a 1 MiB file never grows past the proxy cap.
      writeBytesNoFollow(subagentsInputFile, subagents!.rawBytes);
      chownToSafeIdentity(subagentsInputFile);
    }
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }

  return { inputDir, outputDir, inputFile, adaptiveInputFile, subagentsInputFile };
}
