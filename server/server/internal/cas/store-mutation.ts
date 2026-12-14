// A managed CAS writer owns the pool until its child exits and invalidation finishes.
const writers = new Map<string, () => void>();
export function reserveCasStoreMutation(
  canonicalPath: string,
): (() => void) | undefined {
  if (writers.has(canonicalPath)) return;
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      writers.delete(canonicalPath);
    }
  };
  writers.set(canonicalPath, release);
  return release;
}
export function ownsCasStoreMutation(
  canonicalPath: string,
  reservation: () => void,
) {
  return writers.get(canonicalPath) === reservation;
}

export function hasCasStoreMutation(canonicalPath: string): boolean {
  return writers.has(canonicalPath);
}
