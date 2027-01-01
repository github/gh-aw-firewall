import {
  HOST_EXECUTOR_FRAME_HEADER_BYTES,
  HOST_EXECUTOR_MAX_RESPONSE_BYTES,
  HOST_EXECUTOR_PROTOCOL_VERSION,
  type HostExecutorError,
  type HostExecutorOutcome,
  type HostExecutorState,
} from './host-executor-protocol-constants';

export interface HostExecutorInvocationView {
  state: HostExecutorState;
  cancelGeneration: number;
  outcome?: HostExecutorOutcome;
  result?: string;
  resultDigest?: string;
}

export type HostExecutorResponse =
  | ({
    version: typeof HOST_EXECUTOR_PROTOCOL_VERSION;
    ok: true;
    requestId: string;
    invocationId: string;
  } & HostExecutorInvocationView)
  | {
    version: typeof HOST_EXECUTOR_PROTOCOL_VERSION;
    ok: false;
    requestId?: string;
    error: HostExecutorError;
  };

const CANONICAL_DENIED = Buffer.from(JSON.stringify({
  version: HOST_EXECUTOR_PROTOCOL_VERSION,
  ok: false,
  error: 'denied',
}), 'utf8');

/** The single canonical response for any unauthenticated or invalid request. */
export function canonicalDeniedResponse(): Buffer {
  return Buffer.from(CANONICAL_DENIED);
}

/**
 * Encodes a response payload. A response that would exceed
 * {@link HOST_EXECUTOR_MAX_RESPONSE_BYTES} is replaced by the canonical
 * denial rather than truncated.
 */
export function encodeHostExecutorResponse(response: HostExecutorResponse): Buffer {
  const encoded = Buffer.from(JSON.stringify(response), 'utf8');
  if (encoded.length > HOST_EXECUTOR_MAX_RESPONSE_BYTES) return canonicalDeniedResponse();
  return encoded;
}

/** Prepends the 4-byte big-endian length header. */
export function frameHostExecutorMessage(payload: Buffer): Buffer {
  const header = Buffer.alloc(HOST_EXECUTOR_FRAME_HEADER_BYTES);
  header.writeUInt32BE(payload.length, 0);
  return Buffer.concat([header, payload]);
}
