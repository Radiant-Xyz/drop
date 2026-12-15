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
  return parseLibraryStorageGeneration(raw)?.active === false;
}

export function parseLibraryStorageGeneration(
  raw: string,
):
  | { version: 1; generation: string; active: boolean; operation?: string }
  | undefined {
  try {
    const value = JSON.parse(raw);
    if (
      value?.version === 1 &&
      typeof value.generation === "string" &&
      typeof value.active === "boolean"
    )
      return {
        version: 1,
        generation: value.generation,
        active: value.active,
        operation:
          typeof value.operation === "string" ? value.operation : undefined,
      };
  } catch {
    /* Unknown or malformed protocol data is not current cache authority. */
  }
}
