/**
 * Broker-to-host enclave executor protocol, version 2 (ADR 0002).
 *
 * This module is the host-owned half of the wire contract between the
 * AWF-owned `enclave-mcp-server` broker and the AWF host enclave executor.
 * The broker-side mirror lives in
 * `containers/enclave/mcp-server/host-executor-client.js` and is pinned to this
 * module by `host-executor-protocol.test.ts`, which drives the real client
 * against the real host server over a Unix socket.
 *
 * ## Shape
 *
 * One request is one length-prefixed frame on a fresh Unix-socket connection:
 * a 4-byte big-endian length followed by that many bytes of UTF-8 JSON. The
 * host answers with exactly one frame in the same encoding and closes the
 * connection. There is no streaming, no multiplexing, and no second request
 * per connection.
 *
 * Every request is a single JSON object with exactly the fields listed for its
 * `type` in {@link REQUEST_FIELDS}; unknown fields, duplicate keys, invalid
 * UTF-8, unsupported versions, and unknown types are rejected. There is
 * deliberately no field that can express a command, argv, executable,
 * entrypoint, path, mount, environment variable, network endpoint,
 * credential, image, model, runtime profile, resource limit, UID/GID,
 * timeout, or output limit: the host derives every such setting from its own
 * trusted run state.
 *
 * ## Authentication
 *
 * Every request carries a per-run capability (256 random bits, lowercase hex)
 * that the host generates and compares in constant time. Authorization never
 * depends on a source address, container identity, socket location, or
 * runtime; filesystem modes on the socket and capability file are defense in
 * depth only.
 *
 * ## Failure behavior
 *
 * Every failure is answered with a bounded, canonical, redacted response.
 * Anything rejected before the capability is verified — framing, size,
 * encoding, JSON, authentication, version, type, or schema — produces the
 * identical `denied` response, so an unauthenticated peer learns nothing about
 * which check failed. No rejected request has any execution side effect.
 */

import * as crypto from 'crypto';
import {
  HOST_EXECUTOR_MAX_RESULT_BYTES,
  HOST_EXECUTOR_OUTCOMES,
  HOST_EXECUTOR_PROTOCOL_VERSION,
  type HostExecutorOutcome,
} from './host-executor-protocol-constants';
import { isWellFormedString, type HostExecutorInvokeRequest } from './host-executor-request-decoder';

export * from './host-executor-protocol-constants';
export {
  capabilityMatches,
  decodeHostExecutorRequest,
  generateHostExecutorCapability,
  type HostExecutorCancelRequest,
  type HostExecutorDecodeResult,
  type HostExecutorInvokeRequest,
  type HostExecutorRequest,
  type HostExecutorSettleRequest,
  type HostExecutorStatusRequest,
} from './host-executor-request-decoder';
export * from './host-executor-response-framing';

function sha256Hex(value: string | Buffer): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Immutable hash of an invoke request's execution-relevant fields.
 *
 * `requestId` is excluded so a broker retry with a fresh request ID maps to
 * the same record; any other difference yields a different hash and is
 * rejected as a conflict.
 */
export function hostExecutorInvokeHash(request: HostExecutorInvokeRequest): string {
  return sha256Hex(JSON.stringify([
    HOST_EXECUTOR_PROTOCOL_VERSION,
    request.runId,
    request.entryId,
    request.executorKind,
    request.invocationId,
    request.seedId ?? null,
    request.selector ?? null,
    request.payload,
    request.schemaHash,
    request.admissionId,
  ]));
}

/** Digest the broker echoes back in `settle` to acknowledge a terminal result. */
export function hostExecutorResultDigest(outcome: HostExecutorOutcome, result: string | undefined): string {
  return sha256Hex(JSON.stringify([outcome, result ?? null]));
}

/**
 * Validates a backend-reported bounded result. Results are only carried for
 * `success`; every other outcome crosses the boundary as a bare outcome.
 */
export function isValidHostExecutorResult(outcome: unknown, result: unknown): outcome is HostExecutorOutcome {
  if (typeof outcome !== 'string' || !(HOST_EXECUTOR_OUTCOMES as readonly string[]).includes(outcome)) {
    return false;
  }
  if (outcome !== 'success') return result === undefined;
  return typeof result === 'string'
    && isWellFormedString(result)
    && Buffer.byteLength(result, 'utf8') <= HOST_EXECUTOR_MAX_RESULT_BYTES;
}
