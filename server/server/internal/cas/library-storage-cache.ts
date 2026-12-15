import { readStorageGeneration } from "./storage-generation";
import { hasCasStoreMutation } from "./store-mutation";
import { type Dirent } from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import prisma from "../db/database";
import { ensureCasSchema } from "./db";
import {
  libraryDiskUsageResult,
  type LibraryDiskUsageResult,
} from "../../../utils/library-disk-usage.ts";

/** Validate with O(stores) metadata reads, never O(objects) rescanning. */
export async function libraryStorageBasis(
  root: string,
  shared: boolean,
  recoverStale = true,
) {
  await ensureCasSchema();
  const metadata: unknown[] = ["allocated-v2", root, shared];
  let stable = true;
  let readable = true;
  async function stamp(dir: string) {
    try {
      const st = await fsp.lstat(dir, { bigint: true });
      if (!st.isDirectory()) {
        metadata.push([
          dir,
          String(st.dev),
          String(st.ino),
          String(st.mtimeNs),
          String(st.ctimeNs),
        ]);
        return;
      }
      const generation = await readStorageGeneration(
        dir,
        recoverStale
          ? async () => {
              const canonical = await fsp.realpath(dir);
              if (hasCasStoreMutation(canonical)) return;
              const { withCasStoreMutation } = await import("./store");
              await withCasStoreMutation(dir, async () => {});
            }
          : undefined,
      );
      const current = generation.recovered
        ? await fsp.lstat(dir, { bigint: true })
        : st;
      metadata.push([
        dir,
        String(current.dev),
        String(current.ino),
        String(current.mtimeNs),
        String(current.ctimeNs),
        generation.raw,
      ]);
      if (!generation.stable) stable = false;
      if (!generation.readable) readable = false;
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
    readable,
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
