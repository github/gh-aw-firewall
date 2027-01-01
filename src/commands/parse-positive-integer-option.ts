export function parsePositiveIntegerOption(
  value: unknown,
  optionName: string,
  defaultValue: number,
): number {
  if (value === undefined) return defaultValue;
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${optionName} must be a positive integer`);
  }
  return parsed;
}
