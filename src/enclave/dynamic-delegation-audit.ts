import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/** Bound on one audit line, so a pathological value cannot fill the disk. */
const MAX_AUDIT_LINE_BYTES = 4 * 1024;

/** Truncated SHA-256, so an audit record can correlate without disclosing. */
export function hashForAudit(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Appends one bounded, structured, redacted audit record.
 *
 * Callers pass only hashed selectors and handles, counts, and enumerated
 * categories. The record is truncated rather than dropped so a pathological
 * value can neither fill the disk nor silence the stream.
 */
export function writeDynamicDelegationAudit(
  auditPath: string,
  identity: { runId: string; entryId: string },
  event: string,
  fields: Record<string, unknown>,
): void {
  let line: string;
  try {
    line = JSON.stringify({
      ts: new Date().toISOString(),
      component: 'enclave-dynamic-delegation',
      runId: identity.runId,
      entryId: identity.entryId,
      event,
      ...fields,
    });
  } catch {
    line = JSON.stringify({ ts: new Date().toISOString(), event, error: 'unserializable' });
  }
  if (Buffer.byteLength(line, 'utf8') > MAX_AUDIT_LINE_BYTES) {
    line = JSON.stringify({
      ts: new Date().toISOString(),
      component: 'enclave-dynamic-delegation',
      event,
      truncated: true,
    });
  }
  try {
    fs.mkdirSync(path.dirname(auditPath), { recursive: true, mode: 0o700 });
    fs.appendFileSync(auditPath, `${line}\n`, { mode: 0o600 });
  } catch {
    // Audit is best-effort on a full or read-only disk; the operator-facing
    // logger already carries every failure that blocks admissions.
  }
}
