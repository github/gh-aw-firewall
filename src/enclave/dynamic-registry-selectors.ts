import {
  CANONICAL_DYNAMIC_REPOSITORY_PATTERN,
  type EnclaveDynamicPolicy,
} from '../types/enclave-options';
import type { DynamicAdmissionRequest } from './dynamic-registry-types';

/**
 * Whether a selector is the exact canonical UTF-8 byte sequence ADR 0001
 * requires: no trimming, case folding, Unicode normalization, URL decoding,
 * or alternate syntax before policy matching.
 */
export function isCanonicalDynamicSelector(selector: string): boolean {
  return typeof selector === 'string' && CANONICAL_DYNAMIC_REPOSITORY_PATTERN.test(selector);
}

function ownerOf(selector: string): string {
  return selector.slice(0, selector.indexOf('/'));
}

export function selectorAllowedByPolicy(
  policy: Pick<EnclaveDynamicPolicy, 'allowedRepositories' | 'allowedOwners'>,
  selector: string,
): boolean {
  if (policy.allowedRepositories.includes(selector)) return true;
  return policy.allowedOwners.includes(ownerOf(selector));
}

export function invocationKeyOf(request: DynamicAdmissionRequest): string {
  return [request.runId, request.entryId, request.invocationId].join('\u0000');
}

export function admissionKey(request: DynamicAdmissionRequest): string {
  return [invocationKeyOf(request), request.selector].join('\u0000');
}
