/** Exact-match protocol version. There is no downgrade or feature probing. */
export const HOST_EXECUTOR_PROTOCOL_VERSION = 2;

/** Bounded scheduling/transport grace; never changes the configured policy. */
export const HOST_EXECUTOR_TIMEOUT_GRACE_MS = 1_000;

/** Largest accepted request frame payload, in bytes. */
export const HOST_EXECUTOR_MAX_REQUEST_BYTES = 512 * 1024;

/** Largest response frame payload the host will ever emit, in bytes. */
export const HOST_EXECUTOR_MAX_RESPONSE_BYTES = 64 * 1024;

/** Largest script/task payload, in UTF-8 bytes. */
export const HOST_EXECUTOR_MAX_PAYLOAD_BYTES = 64 * 1024;

/** Largest bounded result an invocation may return, in UTF-8 bytes. */
export const HOST_EXECUTOR_MAX_RESULT_BYTES = 8 * 1024;

/** Largest canonical dynamic selector, in characters. */
export const HOST_EXECUTOR_MAX_SELECTOR_LENGTH = 256;

/** Size of the big-endian frame length prefix. */
export const HOST_EXECUTOR_FRAME_HEADER_BYTES = 4;

/** Capability length in bytes (hex-encoded on the wire). */
export const HOST_EXECUTOR_CAPABILITY_BYTES = 32;

/** 128-bit random request identifier, lowercase hex. */
export const HOST_EXECUTOR_REQUEST_ID_PATTERN = /^[0-9a-f]{32}$/;

/** Broker-generated run, invocation, seed, and admission identifiers. */
export const HOST_EXECUTOR_ID_PATTERN = /^[0-9a-f]{16,64}$/;

/** Stable enclave-entry identifier from the trusted run catalog. */
export const HOST_EXECUTOR_ENTRY_ID_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,62})$/;

/** Lowercase hex SHA-256 (schema hash, result digest). */
export const HOST_EXECUTOR_SHA256_PATTERN = /^[0-9a-f]{64}$/;

export const HOST_EXECUTOR_REQUEST_TYPES = Object.freeze(['invoke', 'cancel', 'settle', 'status'] as const);
export type HostExecutorRequestType = typeof HOST_EXECUTOR_REQUEST_TYPES[number];

export const HOST_EXECUTOR_KINDS = Object.freeze(['script', 'agent'] as const);
export type HostExecutorKind = typeof HOST_EXECUTOR_KINDS[number];

/** Terminal outcomes a settled invocation can report. */
export const HOST_EXECUTOR_OUTCOMES = Object.freeze([
  'success',
  'schema-failure',
  'executor-failure',
  'timeout',
  'cancelled',
] as const);
export type HostExecutorOutcome = typeof HOST_EXECUTOR_OUTCOMES[number];

/** Invocation lifecycle states visible to the broker. */
export const HOST_EXECUTOR_STATES = Object.freeze(['running', 'cancelling', 'terminal', 'settled'] as const);
export type HostExecutorState = typeof HOST_EXECUTOR_STATES[number];

/** Closed set of canonical failure codes. */
export const HOST_EXECUTOR_ERRORS = Object.freeze([
  /** Anything rejected before or during authentication/validation, or a policy denial. */
  'denied',
  /** A `requestId` or cancellation generation that was already used. */
  'replayed',
  /** An invocation or settlement that contradicts the recorded immutable request. */
  'conflict',
  /** The invocation is not known to this run. */
  'unknown-invocation',
  /** The request is not valid in the invocation's current lifecycle state. */
  'invalid-state',
  /** Admissions are closed for this run. */
  'closed',
] as const);
export type HostExecutorError = typeof HOST_EXECUTOR_ERRORS[number];

const COMMON_FIELDS = ['version', 'type', 'requestId', 'runId', 'entryId', 'invocationId', 'capability'] as const;

/** Exact field set accepted for each request type. Nothing else is allowed. */
export const REQUEST_FIELDS: Readonly<Record<HostExecutorRequestType, readonly string[]>> = Object.freeze({
  invoke: Object.freeze([
    ...COMMON_FIELDS,
    'executorKind',
    'seedId',
    'selector',
    'payload',
    'schema',
    'schemaHash',
    'admissionId',
  ]),
  cancel: Object.freeze([...COMMON_FIELDS, 'cancelGeneration']),
  settle: Object.freeze([...COMMON_FIELDS, 'resultDigest']),
  status: Object.freeze([...COMMON_FIELDS]),
});

/** Host-only classifications; never included in protocol responses or caller errors. */
export const HOST_EXECUTOR_REJECTION_STAGES = Object.freeze([
  'size', 'framing', 'connection-timeout', 'encoding', 'json', 'authentication',
  'protocol-version', 'type', 'field-set', 'identity', 'executor-kind', 'selector',
  'payload', 'schema', 'schema-hash', 'admission-identity', 'cancel-generation', 'result-digest',
] as const);
export type HostExecutorRejectionStage = typeof HOST_EXECUTOR_REJECTION_STAGES[number];
