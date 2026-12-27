export const GUEST_PROTOCOL_VERSION = 1 as const;
export const GUEST_MAX_FRAME_BYTES = 1024 * 1024;
export const GUEST_MAX_STREAM_CHUNK_BYTES = 64 * 1024;
export const GUEST_MAX_ENV_ENTRIES = 512;
export const GUEST_MAX_ARGV_ENTRIES = 4096;
export const GUEST_MAX_STRING_BYTES = 256 * 1024;

export type GuestProtocolErrorCode =
  | 'invalid_frame'
  | 'protocol_version_mismatch'
  | 'invalid_request'
  | 'request_in_progress'
  | 'request_not_found'
  | 'tty_unsupported'
  | 'internal_error';

interface ProtocolFrame {
  readonly version: typeof GUEST_PROTOCOL_VERSION;
  readonly type: string;
  readonly requestId: string;
}

export interface GuestReadyFrame extends ProtocolFrame {
  readonly type: 'ready';
  readonly capabilities: {
    readonly stdin: boolean;
    readonly tty: boolean;
    readonly resize: boolean;
  };
}

export interface GuestExecuteFrame extends ProtocolFrame {
  readonly type: 'execute';
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly uid: number;
  readonly gid: number;
  readonly tty: boolean;
  readonly timeoutMs?: number;
}

export interface GuestStreamFrame extends ProtocolFrame {
  readonly type: 'stdout' | 'stderr';
  readonly data: string;
}

export interface GuestStdinFrame extends ProtocolFrame {
  readonly type: 'stdin';
  readonly data?: string;
  readonly eof?: boolean;
}

export interface GuestResizeFrame extends ProtocolFrame {
  readonly type: 'resize';
  readonly columns: number;
  readonly rows: number;
}

export interface GuestCancelFrame extends ProtocolFrame {
  readonly type: 'cancel';
  readonly reason: string;
}

export interface GuestResultFrame extends ProtocolFrame {
  readonly type: 'result';
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
}

export interface GuestErrorFrame extends ProtocolFrame {
  readonly type: 'error';
  readonly code: GuestProtocolErrorCode;
  readonly message: string;
  readonly expectedVersion?: number;
}

export interface GuestShutdownFrame extends ProtocolFrame {
  readonly type: 'shutdown' | 'shutting_down';
}

export type GuestProtocolFrame =
  | GuestReadyFrame
  | GuestExecuteFrame
  | GuestStreamFrame
  | GuestStdinFrame
  | GuestResizeFrame
  | GuestCancelFrame
  | GuestResultFrame
  | GuestErrorFrame
  | GuestShutdownFrame;

export class GuestProtocolError extends Error {
  constructor(
    readonly code: GuestProtocolErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'GuestProtocolError';
  }
}
