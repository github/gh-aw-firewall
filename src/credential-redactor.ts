import { Transform, TransformCallback } from 'stream';

const MAX_PENDING_CHARS = 32 * 1024;
const OVERLAP_CHARS = 8 * 1024;

const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const CREDENTIAL_PATTERNS = [
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  JWT_PATTERN,
];

function fixedLengthMask(value: string): string {
  const marker = '[REDACTED_CREDENTIAL]';
  return (marker + '*'.repeat(Math.max(0, value.length - marker.length))).slice(0, value.length);
}

function redactCredentials(value: string, maskOnlyJwt: boolean): { output: string; shouldStop: boolean } {
  let shouldStop = false;
  let output = value;
  for (const pattern of CREDENTIAL_PATTERNS) {
    pattern.lastIndex = 0;
    output = output.replace(pattern, (match) => {
      if (pattern !== JWT_PATTERN || !maskOnlyJwt) shouldStop = true;
      return fixedLengthMask(match);
    });
  }
  return { output, shouldStop };
}

export class CredentialRedactingStream extends Transform {
  private pending = Buffer.alloc(0);
  private reported = false;

  constructor(private readonly onCredentialDetected: () => void, private readonly maskOnlyJwt = false) {
    super();
  }

  private sanitize(value: Buffer): Buffer {
    const result = redactCredentials(value.toString('latin1'), this.maskOnlyJwt);
    if (result.shouldStop && !this.reported) {
      this.reported = true;
      this.onCredentialDetected();
    }
    return Buffer.from(result.output, 'latin1');
  }

  private safeEmissionLength(emitLength: number): number {
    const value = this.pending.toString('latin1');
    let safeLength = emitLength;
    for (const pattern of CREDENTIAL_PATTERNS) {
      pattern.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(value)) !== null) {
        const matchEnd = match.index + match[0].length;
        if (match.index < safeLength && matchEnd > safeLength) {
          safeLength = match.index;
        }
      }
    }
    return safeLength;
  }

  override _transform(chunk: Buffer | string, encoding: BufferEncoding, callback: TransformCallback): void {
    this.pending = Buffer.concat([
      this.pending,
      Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding),
    ]);

    let newlineIndex = this.pending.indexOf(0x0a);
    while (newlineIndex >= 0) {
      const line = this.pending.subarray(0, newlineIndex + 1);
      this.pending = this.pending.subarray(newlineIndex + 1);
      this.push(this.sanitize(line));
      newlineIndex = this.pending.indexOf(0x0a);
    }

    if (this.pending.length > MAX_PENDING_CHARS) {
      const emitLength = this.safeEmissionLength(this.pending.length - OVERLAP_CHARS);
      if (emitLength > 0) {
        this.push(this.sanitize(this.pending.subarray(0, emitLength)));
        this.pending = this.pending.subarray(emitLength);
      }
    }

    callback();
  }

  override _flush(callback: TransformCallback): void {
    if (this.pending.length > 0) {
      this.push(this.sanitize(this.pending));
      this.pending = Buffer.alloc(0);
    }
    callback();
  }
}
