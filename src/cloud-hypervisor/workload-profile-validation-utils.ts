import { assertSafeWorkloadIdentity } from '../enclave/execution-policy';

export function assertSafeIdentity(value: string, label: string): void {
  assertSafeWorkloadIdentity(value, label, 'Cloud Hypervisor');
}

export function assertClosedObject(
  value: object,
  allowedKeys: readonly string[],
  label: string,
): void {
  const unknown = Object.keys(value).filter((key) => !allowedKeys.includes(key));
  if (unknown.length > 0) {
    throw new Error(`Unknown Cloud Hypervisor ${label} field: ${unknown[0]}`);
  }
}
