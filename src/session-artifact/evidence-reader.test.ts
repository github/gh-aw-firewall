import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  readEvidence, readEvidenceDelta, snapshotEvidenceBaseline, type EvidenceBaseline,
} from './evidence-reader';

describe('session evidence reader', () => {
  let root: string;
  let baseline: EvidenceBaseline;
  let fail: jest.Mock;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'awf-evidence-reader-'));
    baseline = new Map();
    fail = jest.fn();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function snapshot(name: string, contents: string): string {
    const file = path.join(root, name);
    fs.writeFileSync(file, contents);
    const stat = fs.statSync(file);
    baseline.set(file, { contents, dev: stat.dev, ino: stat.ino });
    return file;
  }

  it('observes regular file identity and tolerates missing evidence', () => {
    const file = snapshot('source.jsonl', '{}\n');
    const observed = jest.fn();
    expect(readEvidence(file, fail, observed)).toBe('{}\n');
    expect(observed).toHaveBeenCalledWith(expect.objectContaining({
      dev: baseline.get(file)!.dev, ino: baseline.get(file)!.ino,
    }));
    expect(readEvidence(path.join(root, 'missing'), fail)).toBeUndefined();
    expect(fail).not.toHaveBeenCalled();
  });

  it('rejects invalid UTF-8 without observing the source', () => {
    const file = path.join(root, 'source.jsonl');
    fs.writeFileSync(file, Buffer.from([0xc3, 0x28]));
    const observed = jest.fn();
    expect(readEvidence(file, fail, observed)).toBeUndefined();
    expect(fail).toHaveBeenCalledTimes(1);
    expect(observed).not.toHaveBeenCalled();
  });

  it('returns only append-only deltas, including files absent at startup', () => {
    const file = snapshot('source.jsonl', '{"old":true}\n');
    expect(readEvidenceDelta(file, baseline, fail)).toBe('');
    fs.appendFileSync(file, '{"new":true}\n');
    expect(readEvidenceDelta(file, baseline, fail)).toBe('{"new":true}\n');
    const added = path.join(root, 'new.jsonl');
    baseline.set(added, undefined);
    fs.writeFileSync(added, '{}\n');
    expect(readEvidenceDelta(added, baseline, fail)).toBe('{}\n');
    expect(fail).not.toHaveBeenCalled();
  });

  it.each(['replacement', 'truncation', 'removal'])('fails closed after source %s', change => {
    const file = snapshot('source.jsonl', '{"old":true}\n');
    if (change === 'replacement') {
      fs.renameSync(file, `${file}.old`);
      fs.writeFileSync(file, '{"old":true}\n{}\n');
    } else if (change === 'truncation') {
      fs.writeFileSync(file, '');
    } else {
      fs.unlinkSync(file);
    }
    expect(readEvidenceDelta(file, baseline, fail)).toBeUndefined();
    expect(fail).toHaveBeenCalledTimes(1);
  });

  it('suppresses unchanged JSON snapshots but accepts rewritten snapshots', () => {
    const file = snapshot('models.json', '{"models":[]}\n');
    expect(readEvidenceDelta(file, baseline, fail)).toBeUndefined();
    fs.renameSync(file, `${file}.old`);
    fs.writeFileSync(file, '{"models":["new"]}');
    expect(readEvidenceDelta(file, baseline, fail)).toBe('{"models":["new"]}');
    expect(fail).not.toHaveBeenCalled();
  });

  it('marks unterminated JSONL evidence unsafe at startup and during delta reads', () => {
    const logs = path.join(root, 'squid-logs');
    fs.mkdirSync(logs);
    const file = path.join(logs, 'audit.jsonl');
    fs.writeFileSync(file, '{}');
    snapshotEvidenceBaseline({ workDir: root }, baseline, fail);
    expect(baseline.get(file)?.contents).toBe('{}');
    expect(fail).toHaveBeenCalledTimes(1);
    fail.mockClear();
    expect(readEvidenceDelta(file, baseline, fail)).toBe('');
    expect(fail).toHaveBeenCalledTimes(1);
  });
});
