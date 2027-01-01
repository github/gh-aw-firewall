import {
  decodeHostExecutorRequest,
  generateHostExecutorCapability,
  HOST_EXECUTOR_PROTOCOL_VERSION,
} from './host-executor-protocol';

describe('host executor request rejection order', () => {
  it.each([
    { fields: { type: 'cancel', cancelGeneration: 0 }, stage: 'cancel-generation' },
    { fields: { type: 'settle', resultDigest: '' }, stage: 'result-digest' },
  ])('checks identity before $stage', ({ fields, stage }) => {
    const capability = generateHostExecutorCapability();
    const runId = 'a'.repeat(16);
    const onRejection = jest.fn();
    const decode = (invocationId: string) => decodeHostExecutorRequest(Buffer.from(JSON.stringify({
      version: HOST_EXECUTOR_PROTOCOL_VERSION,
      capability: capability.toString('hex'),
      requestId: 'b'.repeat(32),
      runId,
      entryId: 'entry',
      invocationId,
      ...fields,
    })), { capability, runId, onRejection });

    expect(decode('')).toEqual({ ok: false });
    expect(decode('c'.repeat(16))).toEqual({ ok: false });
    expect(onRejection.mock.calls).toEqual([['identity'], [stage]]);
  });
});
