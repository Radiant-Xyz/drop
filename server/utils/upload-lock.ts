// A single runtime must never write, ingest, or delete the same upload concurrently.
const tails = new Map<string, Promise<void>>();
export async function withUploadLock<T>(
  id: string,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = tails.get(id) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  tails.set(id, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (tails.get(id) === current) tails.delete(id);
  }
}
