import fs from "node:fs/promises";
import path from "node:path";

/** Device/inode identifies bind-mounted aliases within the server's namespace. */
export async function physicalStoreIdentity(dir: string): Promise<string> {
  try {
    const stat = await fs.stat(dir, { bigint: true });
    if (!stat.isDirectory()) throw new Error("CAS store is not a directory");
    if (stat.ino !== BigInt(0)) return `pool:${stat.dev}:${stat.ino}`;
    return `path:${await fs.realpath(dir)}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return `path:${path.resolve(dir)}`;
  }
}
