import { createHash, generateKeyPairSync, sign, verify, type KeyObject } from 'crypto';

export const HTTP_RECEIPT_SCHEMA = 'awf-enclave-http-receipt-v1' as const;

export interface HttpReceiptPayload {
  schema: typeof HTTP_RECEIPT_SCHEMA;
  image: string;
  method: string;
  path: string;
  status: number;
  requestSha256: string;
  responseSha256: string;
  timestamp: string;
  runId?: string;
  actionId?: string;
}

export interface SignedHttpReceipt extends HttpReceiptPayload {
  algorithm: 'ed25519';
  keyId: string;
  signature: string;
}

export interface SignHttpReceiptInput {
  image: string;
  method: string;
  path: string;
  status: number;
  requestSha256: string;
  responseSha256: string;
  timestamp?: string;
  runId?: string;
  actionId?: string;
}

function canonicalPayloadBytes(payload: HttpReceiptPayload): Buffer {
  // Deterministic field order so signing and verification always hash identical bytes.
  const ordered: Record<string, string | number> = {
    schema: payload.schema,
    image: payload.image,
    method: payload.method,
    path: payload.path,
    status: payload.status,
    requestSha256: payload.requestSha256,
    responseSha256: payload.responseSha256,
    timestamp: payload.timestamp,
  };
  if (payload.runId !== undefined) ordered.runId = payload.runId;
  if (payload.actionId !== undefined) ordered.actionId = payload.actionId;
  return Buffer.from(JSON.stringify(ordered), 'utf8');
}

function computeKeyId(spkiDer: Buffer): string {
  return createHash('sha256').update(spkiDer).digest('hex').slice(0, 16);
}

/**
 * Ephemeral per-run Ed25519 signer for host-minted HTTP proxy receipts.
 * The private key stays strictly in host process memory and is never exported.
 */
export class HttpReceiptSigner {
  readonly keyId: string;
  readonly publicKeyPem: string;
  readonly #privateKey: KeyObject;

  constructor() {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    this.#privateKey = privateKey;
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
    this.keyId = computeKeyId(spkiDer);
    this.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  }

  sign(input: SignHttpReceiptInput): SignedHttpReceipt {
    const payload: HttpReceiptPayload = {
      schema: HTTP_RECEIPT_SCHEMA,
      image: input.image,
      method: input.method,
      path: input.path,
      status: input.status,
      requestSha256: input.requestSha256,
      responseSha256: input.responseSha256,
      timestamp: input.timestamp ?? new Date().toISOString(),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.actionId !== undefined ? { actionId: input.actionId } : {}),
    };
    const signature = sign(null, canonicalPayloadBytes(payload), this.#privateKey).toString('base64');
    return {
      ...payload,
      algorithm: 'ed25519',
      keyId: this.keyId,
      signature,
    };
  }
}

export function verifySignedHttpReceipt(receipt: SignedHttpReceipt, publicKeyPem: string): boolean {
  if (!receipt || receipt.schema !== HTTP_RECEIPT_SCHEMA || receipt.algorithm !== 'ed25519') {
    return false;
  }
  if (typeof receipt.signature !== 'string' || receipt.signature.length === 0) {
    return false;
  }
  try {
    const payload: HttpReceiptPayload = {
      schema: receipt.schema,
      image: receipt.image,
      method: receipt.method,
      path: receipt.path,
      status: receipt.status,
      requestSha256: receipt.requestSha256,
      responseSha256: receipt.responseSha256,
      timestamp: receipt.timestamp,
      ...(receipt.runId !== undefined ? { runId: receipt.runId } : {}),
      ...(receipt.actionId !== undefined ? { actionId: receipt.actionId } : {}),
    };
    const sig = Buffer.from(receipt.signature, 'base64');
    return verify(null, canonicalPayloadBytes(payload), publicKeyPem, sig);
  } catch {
    return false;
  }
}
