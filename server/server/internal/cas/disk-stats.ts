import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import type { CasMaintenanceProgress } from "../../../utils/cas-maintenance-progress.ts";
const HASH_RE = /^[0-9a-f]{64}$/;
export interface CasDiskStats {
  snapshotCount: number;
  objectCount: number;
  storedBytes: number;
  logicalBytes: number;
  recipeCounts: { whole: number; chunked: number; delta: number };
}

/** Read measured disk statistics; persistence and authorization belong to the caller. */
export async function readCasDiskStats(
  dir: string,
  onProgress?: (update: CasMaintenanceProgress) => void,
): Promise<CasDiskStats> {
  const stats: CasDiskStats = {
    snapshotCount: 0,
    objectCount: 0,
    storedBytes: 0,
    logicalBytes: 0,
    recipeCounts: { whole: 0, chunked: 0, delta: 0 },
  };

  onProgress?.({ phase: "stats.refs", completed: 0, total: 1 });
  const refsPath = path.join(dir, "refs.json");
  if (fs.existsSync(refsPath)) {
    try {
      const refs = JSON.parse(await fsp.readFile(refsPath, "utf8")) as {
        snapshots?: Record<string, { total_size?: number }>;
      };
      const snaps = Object.values(refs.snapshots ?? {});
      stats.snapshotCount = snaps.length;
      stats.logicalBytes = snaps.reduce(
        (acc, s) => acc + (Number(s.total_size) || 0),
        0,
      );
    } catch {
      // Ignore corrupt/missing refs while computing summary stats
    }
  }

  onProgress?.({ phase: "stats.refs", completed: 1, total: 1 });
  let recipesScanned = 0;
  onProgress?.({ phase: "stats.recipes", completed: 0, total: null });
  // Count recipe types
  const recipesDir = path.join(dir, "recipes");
  if (fs.existsSync(recipesDir)) {
    const walkRecipes = async (cur: string) => {
      const entries = await fsp.readdir(cur, { withFileTypes: true });
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          await walkRecipes(full);
        } else if (ent.isFile() && ent.name.endsWith(".json.zst")) {
          try {
            const raw = zlib.zstdDecompressSync(await fsp.readFile(full));
            const rec = JSON.parse(raw.toString("utf8")) as {
              recipe?: { type?: string };
            };
            const t = rec.recipe?.type;
            if (t === "whole") stats.recipeCounts.whole += 1;
            else if (t === "chunked") stats.recipeCounts.chunked += 1;
            else if (t === "delta") stats.recipeCounts.delta += 1;
          } catch {
            // Skip unreadable recipe
          }
          recipesScanned += 1;
          onProgress?.({
            phase: "stats.recipes",
            completed: recipesScanned,
            total: null,
          });
        }
      }
    };
    await walkRecipes(recipesDir);
  }

  onProgress?.({
    phase: "stats.recipes",
    completed: recipesScanned,
    total: recipesScanned,
  });
  onProgress?.({ phase: "stats.objects", completed: 0, total: null });
  // Count stored objects & bytes
  const objectsDir = path.join(dir, "objects");
  if (fs.existsSync(objectsDir)) {
    const walk = async (cur: string) => {
      const entries = await fsp.readdir(cur, { withFileTypes: true });
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          await walk(full);
        } else if (ent.isFile() && HASH_RE.test(ent.name)) {
          const st = await fsp.stat(full);
          stats.objectCount += 1;
          stats.storedBytes += st.size;
          onProgress?.({
            phase: "stats.objects",
            completed: stats.objectCount,
            total: null,
          });
        }
      }
    };
    await walk(objectsDir);
  }

  onProgress?.({
    phase: "stats.objects",
    completed: stats.objectCount,
    total: stats.objectCount,
  });
  return stats;
}
