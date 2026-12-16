/**
 * Compare user confirmation input against an expected resource name.
 * Trims surrounding whitespace for non-empty names while keeping case sensitivity.
 */
export function matchesTypedConfirmation(
  input: string,
  expected: string,
): boolean {
  if (!expected) return false;
  const trimmedExpected = expected.trim();
  if (!trimmedExpected) return input === expected;
  return input.trim() === trimmedExpected;
}
