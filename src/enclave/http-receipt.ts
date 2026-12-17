import { createHash, generateKeyPairSync, sign, verify, type KeyObject } from 'crypto';

export const HTTP_RECEIPT_SCHEMA = 'awf-enclave-http-receipt-v1' as const;
export const BROWSER_RECEIPT_SCHEMA = 'awf-enclave-browser-receipt-v1' as const;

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

export interface BrowserReceiptPayload {
  schema: typeof BROWSER_RECEIPT_SCHEMA;
  image: string;
  steps_sha256: string;
  final_path: string;
  dialog_count: number;
  dom_sha256: string;
  http_receipt_digests: string[];
  timestamp: string;
  run_id?: string;
  action_id?: string;
}

export interface SignedBrowserReceipt extends BrowserReceiptPayload {
  algorithm: 'ed25519';
  key_id: string;
  signature: string;
}

export interface SignBrowserReceiptInput {
  image: string;
  steps_sha256: string;
  final_path: string;
  dialog_count: number;
  dom_sha256: string;
  http_receipt_digests: string[];
  timestamp?: string;
  run_id?: string;
  action_id?: string;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, val]) => `${JSON.stringify(key)}:${canonicalJson(val)}`).join(',')}}`;
}

export function computeCanonicalJsonSha256(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value), 'utf8').digest('hex');
}

export function computeHttpReceiptDigest(receipt: SignedHttpReceipt): string {
  return computeCanonicalJsonSha256({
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
    algorithm: receipt.algorithm,
    keyId: receipt.keyId,
    signature: receipt.signature,
  });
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

function canonicalBrowserPayloadBytes(payload: BrowserReceiptPayload): Buffer {
  const ordered: Record<string, unknown> = {
    schema: payload.schema,
    image: payload.image,
    steps_sha256: payload.steps_sha256,
    final_path: payload.final_path,
    dialog_count: payload.dialog_count,
    dom_sha256: payload.dom_sha256,
    http_receipt_digests: payload.http_receipt_digests,
    timestamp: payload.timestamp,
  };
  if (payload.run_id !== undefined) ordered.run_id = payload.run_id;
  if (payload.action_id !== undefined) ordered.action_id = payload.action_id;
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

  signBrowserReceipt(input: SignBrowserReceiptInput): SignedBrowserReceipt {
    const payload: BrowserReceiptPayload = {
      schema: BROWSER_RECEIPT_SCHEMA,
      image: input.image,
      steps_sha256: input.steps_sha256,
      final_path: input.final_path,
      dialog_count: input.dialog_count,
      dom_sha256: input.dom_sha256,
      http_receipt_digests: [...input.http_receipt_digests],
      timestamp: input.timestamp ?? new Date().toISOString(),
      ...(input.run_id !== undefined ? { run_id: input.run_id } : {}),
      ...(input.action_id !== undefined ? { action_id: input.action_id } : {}),
    };
    const signature = sign(null, canonicalBrowserPayloadBytes(payload), this.#privateKey).toString('base64');
    return {
      ...payload,
      algorithm: 'ed25519',
      key_id: this.keyId,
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

export function verifySignedBrowserReceipt(receipt: SignedBrowserReceipt, publicKeyPem: string): boolean {
  if (!receipt || receipt.schema !== BROWSER_RECEIPT_SCHEMA || receipt.algorithm !== 'ed25519') {
    return false;
  }
  if (typeof receipt.signature !== 'string' || receipt.signature.length === 0) {
    return false;
  }
  if (!Array.isArray(receipt.http_receipt_digests) || !Number.isInteger(receipt.dialog_count) || receipt.dialog_count < 0) {
    return false;
  }
  try {
    const payload: BrowserReceiptPayload = {
      schema: receipt.schema,
      image: receipt.image,
      steps_sha256: receipt.steps_sha256,
      final_path: receipt.final_path,
      dialog_count: receipt.dialog_count,
      dom_sha256: receipt.dom_sha256,
      http_receipt_digests: [...receipt.http_receipt_digests],
      timestamp: receipt.timestamp,
      ...(receipt.run_id !== undefined ? { run_id: receipt.run_id } : {}),
      ...(receipt.action_id !== undefined ? { action_id: receipt.action_id } : {}),
    };
    const sig = Buffer.from(receipt.signature, 'base64');
    return verify(null, canonicalBrowserPayloadBytes(payload), publicKeyPem, sig);
  } catch {
    return false;
  }
}
