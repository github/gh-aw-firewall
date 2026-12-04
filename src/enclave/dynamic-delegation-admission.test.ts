import {
  DelegationControlError,
  type DelegationIdentity,
} from './delegation-control-client';
import {
  createDynamicDelegationIdentity,
  deriveDelegationIdempotencyKey,
} from './dynamic-delegation-admission';

const NOW = Date.parse('2026-01-01T00:00:00.000Z');
const REQUEST = {
  runId: '42-1',
  enclaveEntryId: 'agent',
  invocationId: '1234567890abcdef',
  repository: 'octo-org/service',
  schemaHash: 'd'.repeat(64),
  requestedTtlSeconds: 120,
};
const IDENTITY: DelegationIdentity = {
  handle: 'test-handle',
  executorBearer: 'test-bearer',
  repository: REQUEST.repository,
  toolPolicy: 'github-repository-read-v1',
  tools: ['issue_read', 'list_issues'],
  expiresAt: new Date(NOW + 120_000),
};

describe('dynamic delegation admission helper', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it.each([1, 120, 600])('binds the invocation deadline to a %s-second TTL plus grace', async (ttl) => {
    const client = { createOrConfirm: jest.fn().mockResolvedValue(IDENTITY) };
    const request = { ...REQUEST, requestedTtlSeconds: ttl };

    await expect(createDynamicDelegationIdentity(client, request)).resolves.toBe(IDENTITY);

    expect(client.createOrConfirm).toHaveBeenCalledTimes(1);
    expect(client.createOrConfirm).toHaveBeenCalledWith({
      ...request,
      invocationExpiresAt: new Date(NOW + (ttl + 30) * 1000),
      idempotencyKey: deriveDelegationIdempotencyKey(
        REQUEST.runId,
        REQUEST.enclaveEntryId,
        REQUEST.invocationId,
        REQUEST.repository,
      ),
    });
    expect(request).not.toHaveProperty('invocationExpiresAt');
    expect(request).not.toHaveProperty('idempotencyKey');
  });

  it('forwards an admitted default-branch SHA unchanged', async () => {
    const admittedDefaultBranchSha = 'a'.repeat(40);
    const identity = { ...IDENTITY, admittedDefaultBranchSha };
    const client = { createOrConfirm: jest.fn().mockResolvedValue(identity) };

    await expect(createDynamicDelegationIdentity(client, {
      ...REQUEST,
      admittedDefaultBranchSha,
    })).resolves.toBe(identity);

    expect(client.createOrConfirm).toHaveBeenCalledWith(expect.objectContaining({
      admittedDefaultBranchSha,
    }));
  });

  it.each([
    new DelegationControlError('denied', 'create-or-confirm', 'policy denial'),
    new DelegationControlError('unavailable', 'create-or-confirm', 'unavailable'),
    new Error('unexpected failure'),
  ])('propagates controller failures unchanged for service-level settlement: %s', async (error) => {
    const client = { createOrConfirm: jest.fn().mockRejectedValue(error) };
    await expect(createDynamicDelegationIdentity(client, REQUEST)).rejects.toBe(error);
    expect(client.createOrConfirm).toHaveBeenCalledTimes(1);
  });

  it('preserves the NUL-delimited SHA-256 idempotency binding', () => {
    const key = deriveDelegationIdempotencyKey('42-1', 'agent', 'invocation', 'octo/repo');
    expect(key).toBe('130b67d43b176a03d6c201fd217a6e5ea54c8c0ae14924902d6bc3a9c6f6c4c0');
    expect(deriveDelegationIdempotencyKey('42-1', 'agent', 'invocation', 'octo/repo')).toBe(key);
    for (let index = 0; index < 4; index += 1) {
      const binding: [string, string, string, string] = ['42-1', 'agent', 'invocation', 'octo/repo'];
      binding[index] += '-changed';
      expect(deriveDelegationIdempotencyKey(...binding)).not.toBe(key);
    }
    expect(deriveDelegationIdempotencyKey('ab', 'c', 'd', 'e'))
      .not.toBe(deriveDelegationIdempotencyKey('a', 'bc', 'd', 'e'));
  });
});
