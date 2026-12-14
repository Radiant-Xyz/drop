import { constants, type Dirent } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import prisma from "../db/database";
import { ensureCasSchema } from "./db";
import {
  libraryStorageGenerationStable,
  libraryDiskUsageResult,
  type LibraryDiskUsageResult,
} from "../../../utils/library-disk-usage.ts";

/** Validate with O(stores) metadata reads, never O(objects) rescanning. */
export async function libraryStorageBasis(root: string, shared: boolean) {
  await ensureCasSchema();
  const metadata: unknown[] = ["allocated-v1", root, shared];
  let stable = true;
  async function stamp(dir: string) {
    try {
      const st = await fsp.lstat(dir, { bigint: true });
      metadata.push([
        dir,
        String(st.dev),
        String(st.ino),
        String(st.mtimeNs),
        String(st.ctimeNs),
      ]);
      if (!st.isDirectory()) return;
      try {
        // The marker is tiny protocol metadata. Bound reads and refuse links or
        // special files instead of loading arbitrary content from the store.
        const file = await fsp.open(
          path.join(dir, ".storage-generation.json"),
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          const info = await file.stat();
          const maxBytes = 4096;
          if (!info.isFile() || info.size > maxBytes) {
            stable = false;
            metadata.push("unsupported-generation-file");
          } else {
            const buffer = Buffer.alloc(maxBytes + 1);
            const { bytesRead } = await file.read({ buffer, position: 0 });
            const raw = buffer.subarray(0, bytesRead).toString("utf8");
            metadata.push(raw);
            if (bytesRead !== info.size || !libraryStorageGenerationStable(raw))
              stable = false;
          }
        } finally {
          await file.close();
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") metadata.push(null);
        else {
          stable = false;
          metadata.push(["unreadable-generation", code]);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      metadata.push([dir, null]);
    }
  }
  await stamp(root);
  if (!shared) {
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(root, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      entries = [];
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name)))
      if (entry.isDirectory()) await stamp(path.join(root, entry.name));
  }
  const revisions = await prisma.$queryRawUnsafe<
    Array<{ store_path: string; revision: string }>
  >(
    `SELECT store_path, revision::text AS revision FROM drop_cas.store_revisions
     WHERE store_path = $1 OR left(store_path, length($2)) = $2 ORDER BY store_path`,
    root,
    root + path.sep,
  );
  metadata.push(revisions);
  return {
    basis: createHash("sha256").update(JSON.stringify(metadata)).digest("hex"),
    stable,
  };
}
export async function cachedLibraryStorage(id: string) {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      basis: string | null;
      store_root: string;
      measurement: LibraryDiskUsageResult;
    }>
  >(
    `SELECT basis, store_root, measurement FROM drop_cas.library_storage_stats WHERE library_id=$1`,
    id,
  );
  const row = rows[0];
  if (!row) return undefined;
  const measurement = libraryDiskUsageResult([
    JSON.stringify({ libraryDiskUsage: row.measurement }),
  ]);
  return measurement ? { ...row, measurement } : undefined;
}
export async function cacheLibraryStorage(
  id: string,
  root: string,
  basis: string | null,
  measurement: LibraryDiskUsageResult,
) {
  await prisma.$executeRawUnsafe(
    `INSERT INTO drop_cas.library_storage_stats (library_id,store_root,basis,measurement)
    VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT(library_id) DO UPDATE SET store_root=EXCLUDED.store_root, basis=EXCLUDED.basis, measurement=EXCLUDED.measurement`,
    id,
    root,
    basis,
    JSON.stringify(measurement),
  );
}
