import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { hashForAudit, writeDynamicDelegationAudit } from './dynamic-delegation-audit';

const IDENTITY = { runId: '42-1', entryId: 'agent' };
const NOW = '2026-01-01T00:00:00.000Z';

describe('dynamic delegation audit helper', () => {
  let auditDir: string;
  let auditPath: string;

  beforeEach(() => {
    auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-delegation-audit-'));
    auditPath = path.join(auditDir, 'private', 'audit.jsonl');
    jest.useFakeTimers().setSystemTime(new Date(NOW));
  });

  afterEach(() => {
    jest.useRealTimers();
    fs.rmSync(auditDir, { recursive: true, force: true });
  });

  it('appends records without changing event names or fields', () => {
    const fields = {
      invocationId: '1234567890abcdef',
      selectorHash: hashForAudit('octo-org/service'),
    };
    writeDynamicDelegationAudit(auditPath, IDENTITY, 'admission-blocked', {
      ...fields,
      reason: 'recovery-incomplete',
    });
    writeDynamicDelegationAudit(auditPath, IDENTITY, 'admission-denied', fields);

    const audit = fs.readFileSync(auditPath, 'utf8');
    expect(audit.endsWith('\n')).toBe(true);
    expect(audit.trim().split('\n').map((line) => JSON.parse(line))).toEqual([
      {
        ts: NOW,
        component: 'enclave-dynamic-delegation',
        ...IDENTITY,
        event: 'admission-blocked',
        ...fields,
        reason: 'recovery-incomplete',
      },
      {
        ts: NOW,
        component: 'enclave-dynamic-delegation',
        ...IDENTITY,
        event: 'admission-denied',
        ...fields,
      },
    ]);
    expect(audit).not.toContain('octo-org/service');
    expect(fs.statSync(path.dirname(auditPath)).mode & 0o777).toBe(0o700);
    expect(fs.statSync(auditPath).mode & 0o777).toBe(0o600);
  });

  it('replaces oversized UTF-8 records with the existing truncation marker', () => {
    writeDynamicDelegationAudit(auditPath, IDENTITY, 'identity-failed', {
      message: '😀'.repeat(1200),
    });
    const line = fs.readFileSync(auditPath, 'utf8').trim();
    expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(4096);
    expect(JSON.parse(line)).toEqual({
      ts: NOW,
      component: 'enclave-dynamic-delegation',
      event: 'identity-failed',
      truncated: true,
    });
  });

  it('preserves the fallback record for unserializable fields', () => {
    const fields: Record<string, unknown> = {};
    fields.circular = fields;
    writeDynamicDelegationAudit(auditPath, IDENTITY, 'usage-accounting-failed', fields);
    expect(JSON.parse(fs.readFileSync(auditPath, 'utf8'))).toEqual({
      ts: NOW,
      event: 'usage-accounting-failed',
      error: 'unserializable',
    });
  });

  it('does not throw when the audit destination cannot be written', () => {
    fs.writeFileSync(path.join(auditDir, 'private'), '');
    expect(() => writeDynamicDelegationAudit(auditPath, IDENTITY, 'recovery-complete', {}))
      .not.toThrow();
  });

  it('preserves the truncated SHA-256 hash used for audit correlation', () => {
    expect(hashForAudit('abc')).toBe('ba7816bf8f01cfea');
    expect(hashForAudit('abc')).toBe(hashForAudit('abc'));
    expect(hashForAudit('abd')).not.toBe(hashForAudit('abc'));
  });
});
