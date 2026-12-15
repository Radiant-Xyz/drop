import { constants } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { parseLibraryStorageGeneration } from "../../../utils/library-disk-usage.ts";

/** Tiny, bounded protocol metadata. Recovery is allowed only after the caller
 * acquires the OS writer lease; an active marker alone is never proof of a crash. */
export async function readStorageGeneration(
  dir: string,
  recover?: () => Promise<void>,
) {
  async function read() {
    try {
      const file = await fsp.open(
        path.join(dir, ".storage-generation.json"),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await file.stat();
        const max = 4096;
        if (!info.isFile() || info.size > max)
          return {
            raw: "unsupported-generation-file",
            stable: false,
            active: false,
            readable: false,
          };
        const buffer = Buffer.alloc(max + 1);
        const { bytesRead } = await file.read({ buffer, position: 0 });
        const raw = buffer.subarray(0, bytesRead).toString("utf8");
        const parsed = parseLibraryStorageGeneration(raw);
        return {
          raw,
          stable: bytesRead === info.size && parsed?.active === false,
          active: bytesRead === info.size && parsed?.active === true,
          readable:
            bytesRead === info.size &&
            (parsed?.active === false || parsed?.operation === "ingest"),
        };
      } finally {
        await file.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT"
        ? { raw: null, stable: true, active: false, readable: true }
        : {
            raw: `unreadable-generation:${code}`,
            stable: false,
            active: false,
            readable: false,
          };
    }
  }
  const before = await read();
  if (!before.active || !recover) return { ...before, recovered: false };
  try {
    await recover();
  } catch {
    /* A live writer or unavailable lease forbids recovery. */
  }
  const after = await read();
  return { ...after, recovered: after.raw !== before.raw };
}
