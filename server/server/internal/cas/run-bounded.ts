/**
 * Execute `worker` over `items` with at most `concurrency` in-flight tasks.
 * Stops pulling new items and rejects on the first error.
 */
export async function runBounded<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let aborted = false;

  const runners = Array.from({ length: limit }, async () => {
    while (!aborted) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      try {
        await worker(items[idx]!);
      } catch (err) {
        aborted = true;
        throw err;
      }
    }
  });

  await Promise.all(runners);
}
