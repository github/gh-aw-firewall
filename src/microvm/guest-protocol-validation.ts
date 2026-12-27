import {
  GUEST_MAX_ARGV_ENTRIES,
  GUEST_MAX_ENV_ENTRIES,
  GUEST_MAX_STREAM_CHUNK_BYTES,
  GUEST_MAX_STRING_BYTES,
  GUEST_PROTOCOL_VERSION,
  GuestProtocolError,
  type GuestProtocolFrame,
} from './guest-protocol-types';

export function validateGuestFrame(value: unknown): asserts value is GuestProtocolFrame {
  const frame = asRecord(value, 'frame');
  const version = frame.version;
  if (version !== GUEST_PROTOCOL_VERSION) {
    throw new GuestProtocolError(
      'protocol_version_mismatch',
      `Unsupported guest protocol version ${String(version)}; ` +
      `expected ${GUEST_PROTOCOL_VERSION}`,
    );
  }
  const type = requiredString(frame.type, 'type', 64);
  requiredRequestId(frame.requestId);
  switch (type) {
    case 'ready':
      return validateReadyFrame(frame);
    case 'execute':
      return validateExecuteFrame(frame);
    case 'stdout':
    case 'stderr':
      return validateStreamFrame(frame);
    case 'stdin':
      return validateStdinFrame(frame);
    case 'resize':
      return validateResizeFrame(frame);
    case 'cancel':
      return validateCancelFrame(frame);
    case 'result':
      return validateResultFrame(frame);
    case 'error':
      return validateErrorFrame(frame);
    case 'shutdown':
    case 'shutting_down':
      return validateShutdownFrame(frame);
    default:
      invalid(`Unknown guest frame type: ${type}`);
  }
}

function validateReadyFrame(frame: Record<string, unknown>): void {
  assertKeys(frame, ['version', 'type', 'requestId', 'capabilities']);
  const capabilities = asRecord(frame.capabilities, 'capabilities');
  assertKeys(capabilities, ['stdin', 'tty', 'resize']);
  requiredBoolean(capabilities.stdin, 'capabilities.stdin');
  requiredBoolean(capabilities.tty, 'capabilities.tty');
  requiredBoolean(capabilities.resize, 'capabilities.resize');
}

function validateExecuteFrame(frame: Record<string, unknown>): void {
  assertKeys(frame, [
    'version', 'type', 'requestId', 'argv', 'env', 'cwd', 'uid', 'gid', 'tty', 'timeoutMs',
  ]);
  if (
    !Array.isArray(frame.argv) ||
    frame.argv.length === 0 ||
    frame.argv.length > GUEST_MAX_ARGV_ENTRIES
  ) {
    invalid(`argv must contain 1-${GUEST_MAX_ARGV_ENTRIES} strings`);
  }
  for (const [index, arg] of frame.argv.entries()) {
    requiredString(arg, `argv[${index}]`, GUEST_MAX_STRING_BYTES);
  }
  const env = asRecord(frame.env, 'env');
  const entries = Object.entries(env);
  if (entries.length > GUEST_MAX_ENV_ENTRIES) {
    invalid(`env exceeds ${GUEST_MAX_ENV_ENTRIES} entries`);
  }
  for (const [name, envValue] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.length > 256) {
      invalid(`Invalid environment variable name: ${name}`);
    }
    requiredString(envValue, `env.${name}`, GUEST_MAX_STRING_BYTES, true);
  }
  const cwd = requiredString(frame.cwd, 'cwd', 4096);
  if (!cwd.startsWith('/') || cwd.includes('\0')) invalid('cwd must be an absolute path');
  positiveInteger(frame.uid, 'uid');
  positiveInteger(frame.gid, 'gid');
  requiredBoolean(frame.tty, 'tty');
  if (frame.timeoutMs !== undefined) positiveInteger(frame.timeoutMs, 'timeoutMs');
}

function validateStreamFrame(frame: Record<string, unknown>): void {
  assertKeys(frame, ['version', 'type', 'requestId', 'data']);
  const data = requiredString(
    frame.data,
    'data',
    Math.ceil(GUEST_MAX_STREAM_CHUNK_BYTES * 4 / 3) + 4,
    true,
  );
  validateBase64Chunk(data);
}

function validateStdinFrame(frame: Record<string, unknown>): void {
  assertKeys(frame, ['version', 'type', 'requestId', 'data', 'eof']);
  if (frame.data === undefined && frame.eof !== true) {
    invalid('stdin requires data or eof=true');
  }
  if (frame.data !== undefined) {
    validateBase64Chunk(requiredString(
      frame.data,
      'data',
      Math.ceil(GUEST_MAX_STREAM_CHUNK_BYTES * 4 / 3) + 4,
      true,
    ));
  }
  if (frame.eof !== undefined) requiredBoolean(frame.eof, 'eof');
}

function validateResizeFrame(frame: Record<string, unknown>): void {
  assertKeys(frame, ['version', 'type', 'requestId', 'columns', 'rows']);
  boundedInteger(frame.columns, 'columns', 1, 65_535);
  boundedInteger(frame.rows, 'rows', 1, 65_535);
}

function validateCancelFrame(frame: Record<string, unknown>): void {
  assertKeys(frame, ['version', 'type', 'requestId', 'reason']);
  requiredString(frame.reason, 'reason', 4096);
}

function validateResultFrame(frame: Record<string, unknown>): void {
  assertKeys(frame, [
    'version', 'type', 'requestId', 'exitCode', 'signal', 'timedOut',
  ]);
  if (frame.exitCode !== null) boundedInteger(frame.exitCode, 'exitCode', 0, 255);
  if (frame.signal !== null) requiredString(frame.signal, 'signal', 64);
  if ((frame.exitCode === null) === (frame.signal === null)) {
    invalid('result must contain exactly one of exitCode or signal');
  }
  requiredBoolean(frame.timedOut, 'timedOut');
}

function validateErrorFrame(frame: Record<string, unknown>): void {
  assertKeys(frame, [
    'version', 'type', 'requestId', 'code', 'message', 'expectedVersion',
  ]);
  if (![
    'invalid_frame',
    'protocol_version_mismatch',
    'invalid_request',
    'request_in_progress',
    'request_not_found',
    'tty_unsupported',
    'internal_error',
  ].includes(String(frame.code))) {
    invalid(`Unknown error code: ${String(frame.code)}`);
  }
  requiredString(frame.message, 'message', 16 * 1024);
  if (frame.expectedVersion !== undefined) {
    positiveInteger(frame.expectedVersion, 'expectedVersion');
  }
}

function validateShutdownFrame(frame: Record<string, unknown>): void {
  assertKeys(frame, ['version', 'type', 'requestId']);
}

function validateBase64Chunk(value: string): void {
  if (value.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) {
    invalid('stream data must be canonical base64');
  }
  if (Buffer.byteLength(value, 'base64') > GUEST_MAX_STREAM_CHUNK_BYTES) {
    invalid(`decoded stream data exceeds ${GUEST_MAX_STREAM_CHUNK_BYTES} bytes`);
  }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid(`${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

function assertKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedKeys = new Set(allowed);
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) invalid(`Unexpected frame property: ${key}`);
  }
}

function requiredRequestId(value: unknown): string {
  const requestId = requiredString(value, 'requestId', 128);
  if (!/^[A-Za-z0-9_.-]+$/.test(requestId)) invalid(`Invalid requestId: ${requestId}`);
  return requestId;
}

function requiredString(
  value: unknown,
  label: string,
  maxBytes: number,
  allowEmpty = false,
): string {
  if (
    typeof value !== 'string' ||
    (!allowEmpty && value.length === 0) ||
    Buffer.byteLength(value, 'utf8') > maxBytes ||
    value.includes('\0')
  ) {
    invalid(`${label} must be a ${allowEmpty ? '' : 'non-empty '}string of at most ${maxBytes} bytes`);
  }
  return value;
}

function requiredBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean') invalid(`${label} must be a boolean`);
  return value;
}

function positiveInteger(value: unknown, label: string): number {
  return boundedInteger(value, label, 1, Number.MAX_SAFE_INTEGER);
}

function boundedInteger(value: unknown, label: string, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || (value as number) < minimum || (value as number) > maximum) {
    invalid(`${label} must be an integer in ${minimum}-${maximum}`);
  }
  return value as number;
}

function invalid(message: string): never {
  throw new GuestProtocolError('invalid_request', message);
}
