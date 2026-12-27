import { validateGuestFrame } from './guest-protocol-validation';

describe('standalone guest frame validation', () => {
  it('reports a version mismatch before checking other fields', () => {
    expect(() => validateGuestFrame({ version: 2 })).toThrow(expect.objectContaining({
      code: 'protocol_version_mismatch',
      message: 'Unsupported guest protocol version 2; expected 1',
    }));
  });

  it.each([
    [{ type: 'ready', capabilities: {} }, 'capabilities.stdin must be a boolean'],
    [{ type: 'execute', argv: ['cmd'], env: { 'bad-name': '' } }, 'Invalid environment variable name: bad-name'],
    [{ type: 'stdout', data: '?' }, 'stream data must be canonical base64'],
    [{ type: 'stdin' }, 'stdin requires data or eof=true'],
    [{ type: 'resize', columns: 0 }, 'columns must be an integer in 1-65535'],
    [{ type: 'cancel' }, 'reason must be a non-empty string of at most 4096 bytes'],
    [{ type: 'result', exitCode: null, signal: null }, 'result must contain exactly one of exitCode or signal'],
    [{ type: 'error', code: 'other' }, 'Unknown error code: other'],
    [{ type: 'shutdown', extra: true }, 'Unexpected frame property: extra'],
    [{ type: 'unknown' }, 'Unknown guest frame type: unknown'],
  ] as const)('preserves the first rejection for %j', (fields, message) => {
    const frame = { version: 1, requestId: 'req', ...fields };
    expect(() => validateGuestFrame(frame)).toThrow(expect.objectContaining({
      code: 'invalid_request',
      message,
    }));
  });
});
