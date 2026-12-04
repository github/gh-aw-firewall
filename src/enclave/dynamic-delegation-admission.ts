import * as crypto from 'crypto';
import type {
  DelegationControlClient,
  DelegationCreateOrConfirmRequest,
  DelegationIdentity,
} from './delegation-control-client';

/** Extra seconds allowed beyond the invocation timeout for broker overhead. */
const INVOCATION_DEADLINE_GRACE_SECONDS = 30;

/**
 * Derives the idempotency key mcpg dedupes retries on. It is a pure function
 * of the invocation binding, so an exact retry replays the same identity and a
 * different selector can never reuse another invocation's key.
 */
export function deriveDelegationIdempotencyKey(
  runId: string,
  entryId: string,
  invocationId: string,
  selector: string,
): string {
  return crypto
    .createHash('sha256')
    .update([runId, entryId, invocationId, selector].join('\u0000'), 'utf8')
    .digest('hex');
}

/** Binds an admitted invocation to its deadline and idempotent control request. */
export function createDynamicDelegationIdentity(
  client: Pick<DelegationControlClient, 'createOrConfirm'>,
  request: Omit<DelegationCreateOrConfirmRequest, 'invocationExpiresAt' | 'idempotencyKey'>,
): Promise<DelegationIdentity> {
  const invocationExpiresAt = new Date(
    Date.now() + (request.requestedTtlSeconds + INVOCATION_DEADLINE_GRACE_SECONDS) * 1000,
  );
  return client.createOrConfirm({
    ...request,
    invocationExpiresAt,
    idempotencyKey: deriveDelegationIdempotencyKey(
      request.runId,
      request.enclaveEntryId,
      request.invocationId,
      request.repository,
    ),
  });
}
