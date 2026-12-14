export interface LibraryDiskUsageResult {
  allocatedBytes: number;
  fileBytes: number;
  files: number;
  measuredAt: string;
}
/** Results come from structured server task logs, including reconnect replay. */
export function libraryDiskUsageResult(
  log: readonly string[],
): LibraryDiskUsageResult | undefined {
  for (let i = log.length - 1; i >= 0; i--) {
    try {
      const result = JSON.parse(log[i]!).libraryDiskUsage;
      if (
        result &&
        [result.allocatedBytes, result.fileBytes, result.files].every(
          (n: unknown) =>
            typeof n === "number" && Number.isSafeInteger(n) && n >= 0,
        ) &&
        typeof result.measuredAt === "string" &&
        Number.isFinite(Date.parse(result.measuredAt))
      )
        return result;
    } catch {
      /* Older and human-readable logs are valid. */
    }
  }
}

/** Legacy stores have no marker. Unknown/active markers disable cache reuse. */
export function libraryStorageGenerationStable(raw: string | null): boolean {
  if (raw === null) return true;
  try {
    const value = JSON.parse(raw);
    return (
      value?.version === 1 &&
      typeof value.generation === "string" &&
      value.active === false
    );
  } catch {
    return false;
  }
}
