import * as crypto from 'crypto';
import { TextDecoder } from 'util';
import { strictParseJson } from '../bounded-execution/strict-json-parser';
import { validateSchema } from '../bounded-execution/finite-schema';
import { finiteSchemaHash } from '../bounded-execution/schema-hash';
import type { FiniteSchemaNode } from '../bounded-execution/finite-schema';
import { CANONICAL_DYNAMIC_REPOSITORY_PATTERN } from '../types/enclave-options';
import {
  HOST_EXECUTOR_CAPABILITY_BYTES,
  HOST_EXECUTOR_ENTRY_ID_PATTERN,
  HOST_EXECUTOR_ID_PATTERN,
  HOST_EXECUTOR_KINDS,
  HOST_EXECUTOR_MAX_PAYLOAD_BYTES,
  HOST_EXECUTOR_MAX_REQUEST_BYTES,
  HOST_EXECUTOR_MAX_SELECTOR_LENGTH,
  HOST_EXECUTOR_PROTOCOL_VERSION,
  HOST_EXECUTOR_REQUEST_ID_PATTERN,
  HOST_EXECUTOR_REQUEST_TYPES,
  HOST_EXECUTOR_SHA256_PATTERN,
  REQUEST_FIELDS,
  type HostExecutorKind,
  type HostExecutorRejectionStage,
  type HostExecutorRequestType,
} from './host-executor-protocol-constants';

const CAPABILITY_PATTERN = /^[0-9a-f]{64}$/;

/** Fields that are optional within {@link REQUEST_FIELDS} (invoke: exactly one of these). */
const OPTIONAL_INVOKE_FIELDS = new Set(['seedId', 'selector']);

interface HostExecutorRequestBase {
  version: typeof HOST_EXECUTOR_PROTOCOL_VERSION;
  requestId: string;
  runId: string;
  entryId: string;
  invocationId: string;
}

export interface HostExecutorInvokeRequest extends HostExecutorRequestBase {
  type: 'invoke';
  executorKind: HostExecutorKind;
  /** Static seed ID from the trusted catalog. Mutually exclusive with `selector`. */
  seedId?: string;
  /** Canonical dynamic selector. Mutually exclusive with `seedId`. */
  selector?: string;
  /** Bounded script (script executor) or task (agent executor) text. */
  payload: string;
  /** Parsed internal schema, independently validated from the original wire grammar. */
  schema: FiniteSchemaNode;
  schemaHash: string;
  admissionId: string;
}

export interface HostExecutorCancelRequest extends HostExecutorRequestBase {
  type: 'cancel';
  cancelGeneration: number;
}

export interface HostExecutorSettleRequest extends HostExecutorRequestBase {
  type: 'settle';
  resultDigest: string;
}

export interface HostExecutorStatusRequest extends HostExecutorRequestBase {
  type: 'status';
}

/** An authenticated, schema-valid request. The capability is never retained. */
export type HostExecutorRequest =
  | HostExecutorInvokeRequest
  | HostExecutorCancelRequest
  | HostExecutorSettleRequest
  | HostExecutorStatusRequest;

export type HostExecutorDecodeResult =
  | { ok: true; request: HostExecutorRequest }
  | { ok: false };

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype;
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/** Rejects unpaired UTF-16 surrogates, which cannot round-trip as UTF-8. */
export function isWellFormedString(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** Generates a fresh per-run capability. */
export function generateHostExecutorCapability(): Buffer {
  return crypto.randomBytes(HOST_EXECUTOR_CAPABILITY_BYTES);
}

/**
 * Compares a wire capability to the run capability in constant time with
 * respect to the capability contents.
 */
export function capabilityMatches(expected: Buffer, presented: unknown): boolean {
  if (expected.length !== HOST_EXECUTOR_CAPABILITY_BYTES) return false;
  if (typeof presented !== 'string' || !CAPABILITY_PATTERN.test(presented)) return false;
  const candidate = Buffer.from(presented, 'hex');
  try {
    return crypto.timingSafeEqual(candidate, expected);
  } finally {
    candidate.fill(0);
  }
}

/**
 * Decodes and validates one request frame payload.
 *
 * Validation order is size → UTF-8 → strict JSON (no duplicate keys, no
 * trailing data) → capability → version → type → closed field set → field
 * values. Every failure returns the same `{ ok: false }` so the caller emits
 * the single canonical `denied` response. The optional origin-only observer
 * receives a closed classification, never raw input or unvalidated identities.
 */
export function decodeHostExecutorRequest(
  payload: Buffer,
  context: {
    capability: Buffer; runId: string;
    onRejection?: (stage: HostExecutorRejectionStage) => void;
  },
): HostExecutorDecodeResult {
  const deny = (stage: HostExecutorRejectionStage): HostExecutorDecodeResult => {
    context.onRejection?.(stage);
    return { ok: false };
  };
  if (payload.length === 0 || payload.length > HOST_EXECUTOR_MAX_REQUEST_BYTES) return deny('size');

  let text: string;
  try {
    text = utf8Decoder.decode(payload);
  } catch {
    return deny('encoding');
  }

  // The strict parser rejects duplicate keys and trailing data; `JSON.parse`
  // then produces the value with own-property semantics, so a `__proto__`
  // key surfaces as an ordinary (and therefore unknown) field instead of
  // altering the prototype.
  if (!strictParseJson(text)) return deny('json');
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return deny('json');
  }
  if (!isPlainObject(raw)) return deny('json');

  if (!capabilityMatches(context.capability, raw.capability)) return deny('authentication');

  if (raw.version !== HOST_EXECUTOR_PROTOCOL_VERSION) return deny('protocol-version');
  const type = raw.type;
  if (typeof type !== 'string' || !(HOST_EXECUTOR_REQUEST_TYPES as readonly string[]).includes(type)) {
    return deny('type');
  }
  const allowed = REQUEST_FIELDS[type as HostExecutorRequestType];
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) return deny('field-set');
  }
  for (const key of allowed) {
    if (!hasOwn(raw, key) && !(type === 'invoke' && OPTIONAL_INVOKE_FIELDS.has(key))) return deny('field-set');
  }

  const { requestId, runId, entryId, invocationId } = raw;
  if (typeof requestId !== 'string' || !HOST_EXECUTOR_REQUEST_ID_PATTERN.test(requestId)) return deny('identity');
  if (typeof runId !== 'string' || !HOST_EXECUTOR_ID_PATTERN.test(runId)) return deny('identity');
  if (runId !== context.runId) return deny('identity');
  if (typeof entryId !== 'string' || !HOST_EXECUTOR_ENTRY_ID_PATTERN.test(entryId)) return deny('identity');
  if (typeof invocationId !== 'string' || !HOST_EXECUTOR_ID_PATTERN.test(invocationId)) return deny('identity');

  const base: HostExecutorRequestBase = {
    version: HOST_EXECUTOR_PROTOCOL_VERSION,
    requestId,
    runId,
    entryId,
    invocationId,
  };

  return decodeRequestFields(type as HostExecutorRequestType, raw, base, deny);
}

function decodeRequestFields(
  type: HostExecutorRequestType,
  raw: Record<string, unknown>,
  base: HostExecutorRequestBase,
  deny: (stage: HostExecutorRejectionStage) => HostExecutorDecodeResult,
): HostExecutorDecodeResult {
  switch (type) {
    case 'invoke': {
      const {
        executorKind, seedId, selector, payload: body, schema: rawSchema, schemaHash, admissionId,
      } = raw;
      if (typeof executorKind !== 'string'
        || !(HOST_EXECUTOR_KINDS as readonly string[]).includes(executorKind)) {
        return deny('executor-kind');
      }
      const hasSeed = hasOwn(raw, 'seedId');
      const hasSelector = hasOwn(raw, 'selector');
      if (hasSeed === hasSelector) return deny('selector');
      if (hasSeed && (typeof seedId !== 'string' || !HOST_EXECUTOR_ID_PATTERN.test(seedId))) return deny('selector');
      if (hasSelector) {
        if (executorKind !== 'agent') return deny('selector');
        if (typeof selector !== 'string'
          || selector.length > HOST_EXECUTOR_MAX_SELECTOR_LENGTH
          || !CANONICAL_DYNAMIC_REPOSITORY_PATTERN.test(selector)) {
          return deny('selector');
        }
      }
      if (typeof body !== 'string' || body.length === 0 || !isWellFormedString(body)) return deny('payload');
      if (Buffer.byteLength(body, 'utf8') > HOST_EXECUTOR_MAX_PAYLOAD_BYTES) return deny('payload');
      if (typeof schemaHash !== 'string' || !HOST_EXECUTOR_SHA256_PATTERN.test(schemaHash)) return deny('schema-hash');
      if (typeof admissionId !== 'string' || !HOST_EXECUTOR_ID_PATTERN.test(admissionId)) return deny('admission-identity');
      const schemaValidation = validateSchema(rawSchema);
      if (!schemaValidation.valid) return deny('schema');
      if (finiteSchemaHash(rawSchema) !== schemaHash) return deny('schema-hash');
      const request: HostExecutorInvokeRequest = {
        ...base,
        type: 'invoke',
        executorKind: executorKind as HostExecutorKind,
        payload: body,
        schema: schemaValidation.schema,
        schemaHash,
        admissionId,
      };
      if (hasSeed) request.seedId = seedId as string;
      else request.selector = selector as string;
      return { ok: true, request };
    }
    case 'cancel': {
      const { cancelGeneration } = raw;
      if (!Number.isSafeInteger(cancelGeneration) || (cancelGeneration as number) < 1) return deny('cancel-generation');
      return { ok: true, request: { ...base, type: 'cancel', cancelGeneration: cancelGeneration as number } };
    }
    case 'settle': {
      const { resultDigest } = raw;
      if (typeof resultDigest !== 'string' || !HOST_EXECUTOR_SHA256_PATTERN.test(resultDigest)) return deny('result-digest');
      return { ok: true, request: { ...base, type: 'settle', resultDigest } };
    }
    case 'status':
      return { ok: true, request: { ...base, type: 'status' } };
  }
  /* istanbul ignore next -- exhaustive switch */
  return deny('type');
}
