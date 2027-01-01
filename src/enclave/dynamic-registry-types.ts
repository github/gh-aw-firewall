import type { EnclaveDynamicPolicy } from '../types/enclave-options';
import type { EnclaveInformationBudgetLedger } from './information-budget';

/** Single non-disclosing outcome returned for every admission failure. */
export const CANONICAL_DENIAL_REASON = 'enclave dynamic repository admission denied';

export type DynamicAdmissionOutcome =
  | {
    admitted: true;
    repo: string;
    /**
     * Admitted default-branch SHA, when AWF resolved one through an
     * already-authorized, repository-confined path *before* content exposure.
     *
     * ADR 0001 makes this optional and matches mcpg's optional
     * `admitted_default_branch_sha`. When it is absent every repository read
     * for the invocation is audited as a live read rather than a
     * snapshot-consistent one; AWF never fabricates a SHA and never widens a
     * token or tool in order to obtain one.
     */
    defaultBranchSha?: string;
    /**
     * Opaque handle for `DynamicRepositoryRegistry.commitUsage`. Equal
     * to the idempotency key, so a retried admission settles the same charge.
     */
    usageHandle: string;
  }
  | { admitted: false; reason: typeof CANONICAL_DENIAL_REASON };

export interface DynamicAdmissionRequest {
  runId: string;
  entryId: string;
  invocationId: string;
  /** Caller-supplied selector, validated for exact canonical form before matching. */
  selector: string;
}

/** Actual per-invocation usage reported once an admitted invocation finishes. */
export interface DynamicAdmissionUsage {
  /** Response bytes the invocation actually emitted. */
  outputBytes: number;
  /** Wall-clock seconds the invocation actually consumed. */
  executionSeconds: number;
}

/** Read-only view of an envelope's run-wide quota consumption. */
export interface DynamicQuotaUsage {
  invocations: { debited: number; reserved: number; limit: number };
  outputBytes: { debited: number; reserved: number; limit: number };
  executionSeconds: { debited: number; reserved: number; limit: number };
}

/**
 * Resolves the admitted repository's default-branch SHA. Injectable for tests.
 *
 * Returning `undefined` means "AWF has no already-authorized, repository-
 * confined way to resolve it", which is admitted as a live read rather than
 * denied. Returning an empty string, a non-string, or throwing is a resolution
 * *failure* and denies the admission.
 */
export type DefaultBranchResolver = (repo: string) =>
  Promise<string | undefined> | string | undefined;

/**
 * Injectable elapsed-time source used only for admission timing normalization,
 * so tests can assert the fixed bucket exactly instead of racing real timers.
 * Policy expiry is always evaluated against the real wall clock.
 */
export interface DynamicAdmissionClock {
  nowMs(): number;
  sleep(ms: number): Promise<void>;
}

/** Secret-independent jitter in `[0, 1000]` milliseconds. */
export type DynamicAdmissionJitterSource = () => number;

export interface DynamicRepositoryRegistryOptions {
  policy: EnclaveDynamicPolicy;
  resolveDefaultBranchSha: DefaultBranchResolver;
  /**
   * The live per-repository information ledger static executors already debit.
   * Dynamic admission registers into this same ledger so an admitted
   * repository cannot fork or refill a disclosure budget by switching
   * admission modes.
   */
  ledger: EnclaveInformationBudgetLedger;
  clock?: DynamicAdmissionClock;
  jitter?: DynamicAdmissionJitterSource;
}
