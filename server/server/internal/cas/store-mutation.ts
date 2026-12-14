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
      for (const [key, owner] of writers)
        if (owner === release) writers.delete(key);
    }
  };
  writers.set(canonicalPath, release);
  return release;
}

/** Bind a physical pool identity after the OS lease has been acquired. */
export function bindCasStoreMutation(key: string, reservation: () => void) {
  const owner = writers.get(key);
  if (owner && owner !== reservation) return false;
  writers.set(key, reservation);
  return true;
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
