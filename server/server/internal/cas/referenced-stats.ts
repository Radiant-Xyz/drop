import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import type { CasDiskStats } from "./disk-stats.ts";
import { runBounded } from "./run-bounded.ts";
import type { CasMaintenanceProgress } from "../../../utils/cas-maintenance-progress.ts";

export interface StatsSnapshot {
  treeHash: string;
  totalSize: number;
}
const HASH = /^[0-9a-f]{64}$/;
function hash(value: unknown): string {
  if (typeof value !== "string" || !HASH.test(value))
    throw new Error("Invalid CAS reference in statistics");
  return value;
}
/** Union of objects required by this game's snapshots, including transitive delta bases.
 * These bytes may also belong to other games; they are not exclusive/reclaimable bytes.
 */
export async function readReferencedCasStats(
  dir: string,
  snapshots: readonly StatsSnapshot[],
  report?: (update: CasMaintenanceProgress) => void,
): Promise<CasDiskStats> {
  const stats: CasDiskStats = {
    snapshotCount: snapshots.length,
    logicalBytes: 0,
    objectCount: 0,
    storedBytes: 0,
    recipeCounts: { whole: 0, chunked: 0, delta: 0 },
  };
  const visitedFiles = new Set<string>();
  const objects = new Set<string>();
  const read = async (kind: string, key: string) =>
    JSON.parse(
      zlib
        .zstdDecompressSync(
          await fsp.readFile(
            path.join(dir, kind, key.slice(0, 2), `${key}.json.zst`),
          ),
        )
        .toString("utf8"),
    );
  report?.({ phase: "stats.refs", completed: 0, total: snapshots.length });
  for (const [index, snapshot] of snapshots.entries()) {
    if (!Number.isSafeInteger(snapshot.totalSize) || snapshot.totalSize < 0)
      throw new Error("Invalid snapshot size in statistics");
    stats.logicalBytes += snapshot.totalSize;
    const tree = await read("trees", hash(snapshot.treeHash));
    if (!Array.isArray(tree.files))
      throw new Error("Invalid CAS tree in statistics");
    for (const file of tree.files) visitedFiles.add(hash(file.file_hash));
    report?.({
      phase: "stats.refs",
      completed: index + 1,
      total: snapshots.length,
    });
  }
  report?.({ phase: "stats.recipes", completed: 0, total: null });
  let completed = 0;
  let wave = [...visitedFiles];
  while (wave.length > 0) {
    const nextWave: string[] = [];
    await runBounded(wave, 16, async (key) => {
      const record = await read("recipes", key);
      if (record.file_hash !== key)
        throw new Error("CAS recipe hash mismatch in statistics");
      const recipe = record.recipe;
      switch (recipe?.type) {
        case "whole":
          objects.add(hash(recipe.object));
          stats.recipeCounts.whole++;
          break;
        case "chunked":
          if (!Array.isArray(recipe.chunks))
            throw new Error("Invalid chunked CAS recipe in statistics");
          for (const chunk of recipe.chunks) objects.add(hash(chunk.object));
          stats.recipeCounts.chunked++;
          break;
        case "delta": {
          objects.add(hash(recipe.delta_object));
          const base = hash(recipe.base_file_hash);
          if (!visitedFiles.has(base)) {
            visitedFiles.add(base);
            nextWave.push(base);
          }
          stats.recipeCounts.delta++;
          break;
        }
        default:
          throw new Error("Unknown CAS recipe type in statistics");
      }
      report?.({ phase: "stats.recipes", completed: ++completed, total: null });
    });
    wave = nextWave;
  }
  report?.({ phase: "stats.recipes", completed, total: completed });
  report?.({ phase: "stats.objects", completed: 0, total: objects.size });
  await runBounded([...objects], 32, async (key) => {
    const entry = await fsp.stat(
      path.join(dir, "objects", key.slice(0, 2), key.slice(2, 4), key),
    );
    if (!entry.isFile()) throw new Error("Invalid CAS object in statistics");
    stats.storedBytes += entry.size;
    stats.objectCount++;
    report?.({
      phase: "stats.objects",
      completed: stats.objectCount,
      total: objects.size,
    });
  });
  return stats;
}
