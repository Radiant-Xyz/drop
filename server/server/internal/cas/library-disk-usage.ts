import fsp from "node:fs/promises";
import path from "node:path";

import type { LibraryDiskUsageResult } from "../../../utils/library-disk-usage.ts";
export type LibraryDiskUsage = LibraryDiskUsageResult;

/** POSIX allocated blocks, like du, rather than the apparent length of files.
 * Count hard links once, include directory/metadata allocation, and never follow
 * symlinks out of the selected CAS roots. Other errors abort the measurement.
 */
export async function measureLibraryDiskUsage(
  root: string,
  report: (files: number) => void = () => {},
): Promise<LibraryDiskUsage> {
  let allocated = BigInt(0),
    apparent = BigInt(0),
    files = 0;
  const linked = new Set<string>();
  const directories = new Set<string>();
  const stack = [root];
  while (stack.length) {
    const current = stack.pop()!;
    let stat;
    try {
      stat = await fsp.lstat(current, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (current === root && !stat.isDirectory())
      throw new Error("CAS storage root is not a directory");
    const inode = `${stat.dev}:${stat.ino}`;
    if (stat.isDirectory()) {
      if (directories.has(inode)) continue;
      directories.add(inode);
    } else if (stat.nlink > BigInt(1)) {
      if (linked.has(inode)) continue;
      linked.add(inode);
    }
    if (typeof stat.blocks !== "bigint" || stat.blocks < BigInt(0))
      throw new Error("Filesystem does not report allocated blocks");
    allocated += stat.blocks * BigInt(512);
    if (stat.isFile()) {
      apparent += stat.size;
      report(++files);
    }
    if (stat.isDirectory()) {
      let directory: Awaited<ReturnType<typeof fsp.opendir>>;
      try {
        directory = await fsp.opendir(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      for await (const entry of directory)
        stack.push(path.join(current, entry.name));
    }
  }
  const allocatedBytes = Number(allocated),
    fileBytes = Number(apparent);
  if (!Number.isSafeInteger(allocatedBytes) || !Number.isSafeInteger(fileBytes))
    throw new Error("Library size exceeds supported measurement precision");
  return {
    allocatedBytes,
    fileBytes,
    files,
    measuredAt: new Date().toISOString(),
  };
}

/** Bound NAS IO to a single scan; a failed scan must not poison later work. */
export class LibraryDiskScanQueue {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(scan: () => Promise<T>): Promise<T> {
    const result = this.tail.then(scan);
    this.tail = result.catch(() => {});
    return result;
  }
}
