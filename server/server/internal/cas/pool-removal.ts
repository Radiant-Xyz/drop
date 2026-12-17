import fsp from "node:fs/promises";
import path from "node:path";
import { physicalStoreIdentity } from "./store-identity.ts";

const SAFE_GAME_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;
const HEX2_RE = /^[0-9a-f]{2}$/;
const HASH64_RE = /^[0-9a-f]{64}$/;
const CAS_ROOT_FILES = new Set([
  "refs.json",
  ".storage-generation.json",
  ".drop-cas-writer.lock",
  ".rar-scratch-gc.lock",
]);

export type CasPoolScope = "shared" | "per-game";

export interface CasPoolRemovalProgress {
  completedFiles: number;
  totalFiles: number;
}

export interface CasPoolRemovalResult {
  removedFiles: number;
  leftoverPaths: string[];
  leftoverCount: number;
}

export function extractLibraryBaseDir(options: unknown): string | null {
  if (!options || typeof options !== "object") return null;
  const raw = (options as { baseDir?: unknown }).baseDir;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPathInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function isSameOrNestedPath(a: string, b: string): boolean {
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return (
    isPathInside(resolvedA, resolvedB) || isPathInside(resolvedB, resolvedA)
  );
}

async function resolveCanonicalDirectory(dir: string): Promise<string> {
  const resolved = path.resolve(dir);
  const trailing: string[] = [];
  let cursor = resolved;
  for (;;) {
    try {
      const real = await fsp.realpath(cursor);
      return trailing.length ? path.join(real, ...trailing.reverse()) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      trailing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export async function hasOverlappingLibraryBaseDir(
  targetBaseDir: string,
  otherBaseDirs: readonly string[],
): Promise<boolean> {
  const canonicalTarget = await resolveCanonicalDirectory(targetBaseDir);
  const targetIdentity = await physicalStoreIdentity(targetBaseDir);
  const targetSharedIdentity = await physicalStoreIdentity(
    path.join(targetBaseDir, "shared"),
  );

  for (const other of otherBaseDirs) {
    if (!other) continue;
    const canonicalOther = await resolveCanonicalDirectory(other);
    if (isSameOrNestedPath(canonicalTarget, canonicalOther)) return true;

    const otherIdentity = await physicalStoreIdentity(other);
    if (targetIdentity === otherIdentity) return true;

    const otherSharedIdentity = await physicalStoreIdentity(
      path.join(other, "shared"),
    );
    if (targetSharedIdentity === otherSharedIdentity) return true;
  }

  return false;
}

export async function rmdirIfEmpty(dir: string): Promise<void> {
  try {
    await fsp.rmdir(dir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (
      code !== "ENOENT" &&
      code !== "ENOTEMPTY" &&
      code !== "EEXIST" &&
      code !== "ENOTDIR"
    ) {
      throw error;
    }
  }
}

async function isRealDirectory(dir: string): Promise<boolean> {
  try {
    const st = await fsp.lstat(dir);
    return st.isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

async function readdirIgnoreMissing(dir: string) {
  try {
    return await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw error;
  }
}

async function collectTrackedStoreEntries(storeDir: string): Promise<{
  files: string[];
  pruneDirs: string[];
}> {
  if (!(await isRealDirectory(storeDir))) {
    return { files: [], pruneDirs: [] };
  }

  const files: string[] = [];
  const pruneDirs: string[] = [];

  for (const entry of await readdirIgnoreMissing(storeDir)) {
    if (entry.isFile() && CAS_ROOT_FILES.has(entry.name)) {
      files.push(path.join(storeDir, entry.name));
    }
  }

  const objectsDir = path.join(storeDir, "objects");
  if (await isRealDirectory(objectsDir)) {
    for (const h0h1Entry of await readdirIgnoreMissing(objectsDir)) {
      if (!h0h1Entry.isDirectory() || !HEX2_RE.test(h0h1Entry.name)) continue;
      const h0h1Dir = path.join(objectsDir, h0h1Entry.name);
      for (const h2h3Entry of await readdirIgnoreMissing(h0h1Dir)) {
        if (!h2h3Entry.isDirectory() || !HEX2_RE.test(h2h3Entry.name)) continue;
        const h2h3Dir = path.join(h0h1Dir, h2h3Entry.name);
        const prefix = h0h1Entry.name + h2h3Entry.name;
        for (const objEntry of await readdirIgnoreMissing(h2h3Dir)) {
          if (
            objEntry.isFile() &&
            HASH64_RE.test(objEntry.name) &&
            objEntry.name.startsWith(prefix)
          ) {
            files.push(path.join(h2h3Dir, objEntry.name));
          }
        }
        pruneDirs.push(h2h3Dir);
      }
      pruneDirs.push(h0h1Dir);
    }
    pruneDirs.push(objectsDir);
  }

  for (const sub of ["recipes", "trees"] as const) {
    const subDir = path.join(storeDir, sub);
    if (!(await isRealDirectory(subDir))) continue;
    for (const h0h1Entry of await readdirIgnoreMissing(subDir)) {
      if (!h0h1Entry.isDirectory() || !HEX2_RE.test(h0h1Entry.name)) continue;
      const h0h1Dir = path.join(subDir, h0h1Entry.name);
      for (const fileEntry of await readdirIgnoreMissing(h0h1Dir)) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith(".json.zst")) {
          continue;
        }
        const stem = fileEntry.name.slice(0, -".json.zst".length);
        if (HASH64_RE.test(stem) && stem.startsWith(h0h1Entry.name)) {
          files.push(path.join(h0h1Dir, fileEntry.name));
        }
      }
      pruneDirs.push(h0h1Dir);
    }
    pruneDirs.push(subDir);
  }

  pruneDirs.push(storeDir);
  return { files, pruneDirs };
}

async function unlinkTrackedFiles(
  files: readonly string[],
  onProgress?: (progress: CasPoolRemovalProgress) => void,
): Promise<number> {
  const totalFiles = files.length;
  let removedFiles = 0;

  if (totalFiles > 0) {
    onProgress?.({ completedFiles: 0, totalFiles });
  }

  for (let i = 0; i < files.length; i++) {
    try {
      await fsp.unlink(files[i]!);
      removedFiles++;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw error;
      }
    }
    const completedFiles = i + 1;
    if (completedFiles === totalFiles || completedFiles % 25 === 0) {
      onProgress?.({ completedFiles, totalFiles });
    }
  }

  return removedFiles;
}

/**
 * Remove only verified CAS-schema regular files inside `storeDir` (`objects/`,
 * `recipes/`, `trees/`, `refs.json`, `.storage-generation.json`, `.drop-cas-writer.lock`,
 * `.rar-scratch-gc.lock`) and prune resulting empty directories bottom-up.
 * Unrecognized files and symlinks stay untouched.
 */
export async function removeCasStoreFiles(
  storeDir: string,
  onProgress?: (progress: CasPoolRemovalProgress) => void,
): Promise<{ removedFiles: number }> {
  const { files, pruneDirs } = await collectTrackedStoreEntries(storeDir);
  const removedFiles = await unlinkTrackedFiles(files, onProgress);
  for (const dir of pruneDirs) {
    await rmdirIfEmpty(dir);
  }
  return { removedFiles };
}

async function inspectRemainingStoreSubtree(
  dir: string,
  relPrefix: string,
  depth: number,
  maxDepth: number,
  paths: string[],
  countRef: { count: number },
  sampleLimit: number,
): Promise<void> {
  const entries = await readdirIgnoreMissing(dir);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = `${relPrefix}/${entry.name}`;
    if (entry.isDirectory() && depth < maxDepth) {
      const subDir = path.join(dir, entry.name);
      const before = countRef.count;
      await inspectRemainingStoreSubtree(
        subDir,
        rel,
        depth + 1,
        maxDepth,
        paths,
        countRef,
        sampleLimit,
      );
      if (countRef.count === before) {
        countRef.count++;
        if (paths.length < sampleLimit) paths.push(`${rel}/`);
      }
    } else {
      countRef.count++;
      if (paths.length < sampleLimit) {
        paths.push(entry.isDirectory() ? `${rel}/` : rel);
      }
    }
  }
}

async function findLeftoverPoolEntries(
  resolvedBase: string,
  scope: CasPoolScope,
  trackedGameIds: readonly string[],
  sampleLimit = 10,
): Promise<{ leftoverPaths: string[]; leftoverCount: number }> {
  if (!(await isRealDirectory(resolvedBase))) {
    return { leftoverPaths: [], leftoverCount: 0 };
  }

  const paths: string[] = [];
  const countRef = { count: 0 };
  const expectedSubdir = scope === "shared" ? "shared" : "games";
  const topEntries = await readdirIgnoreMissing(resolvedBase);
  topEntries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of topEntries) {
    if (entry.name !== expectedSubdir) {
      countRef.count++;
      if (paths.length < sampleLimit) {
        paths.push(entry.isDirectory() ? `${entry.name}/` : entry.name);
      }
      continue;
    }

    if (scope === "shared") {
      if (entry.isDirectory()) {
        const sharedDir = path.join(resolvedBase, "shared");
        const before = countRef.count;
        await inspectRemainingStoreSubtree(
          sharedDir,
          "shared",
          1,
          4,
          paths,
          countRef,
          sampleLimit,
        );
        if (countRef.count === before) {
          countRef.count++;
          if (paths.length < sampleLimit) paths.push("shared/");
        }
      } else {
        countRef.count++;
        if (paths.length < sampleLimit) paths.push("shared");
      }
      continue;
    }

    if (!entry.isDirectory()) {
      countRef.count++;
      if (paths.length < sampleLimit) paths.push("games");
      continue;
    }

    const trackedSet = new Set(trackedGameIds);
    const gamesDir = path.join(resolvedBase, "games");
    const gameEntries = await readdirIgnoreMissing(gamesDir);
    gameEntries.sort((a, b) => a.name.localeCompare(b.name));
    if (gameEntries.length === 0) {
      countRef.count++;
      if (paths.length < sampleLimit) paths.push("games/");
      continue;
    }

    for (const gameEntry of gameEntries) {
      const rel = `games/${gameEntry.name}`;
      if (!gameEntry.isDirectory() || !trackedSet.has(gameEntry.name)) {
        countRef.count++;
        if (paths.length < sampleLimit) {
          paths.push(gameEntry.isDirectory() ? `${rel}/` : rel);
        }
        continue;
      }
      const gameDir = path.join(gamesDir, gameEntry.name);
      const before = countRef.count;
      await inspectRemainingStoreSubtree(
        gameDir,
        rel,
        1,
        4,
        paths,
        countRef,
        sampleLimit,
      );
      if (countRef.count === before) {
        countRef.count++;
        if (paths.length < sampleLimit) paths.push(`${rel}/`);
      }
    }
  }

  return {
    leftoverPaths: paths,
    leftoverCount: countRef.count,
  };
}

/**
 * Remove only CAS-owned tracked files inside `baseDir` (`shared/` or tracked
 * `games/<gameId>/` stores), leave any untracked files or detached stores
 * untouched, prune empty parent directories (`games/`, `baseDir`), and report
 * any remaining paths inside `baseDir`.
 */
export async function removeCasLibraryPoolFiles(
  baseDir: string,
  scope: CasPoolScope,
  gameIds: readonly string[],
  onProgress?: (progress: CasPoolRemovalProgress) => void,
): Promise<CasPoolRemovalResult> {
  if (!baseDir || !path.isAbsolute(baseDir)) {
    throw new Error("CAS library base directory must be an absolute path");
  }
  const resolvedBase = path.resolve(baseDir);
  if (resolvedBase === path.parse(resolvedBase).root) {
    throw new Error("Refusing to remove CAS pool at filesystem root");
  }

  const storeDirs: string[] = [];
  if (scope === "shared") {
    storeDirs.push(path.join(resolvedBase, "shared"));
  } else {
    for (const gameId of gameIds) {
      if (!SAFE_GAME_ID_RE.test(gameId)) {
        throw new Error(`Invalid game ID during pool removal: ${gameId}`);
      }
      storeDirs.push(path.join(resolvedBase, "games", gameId));
    }
  }

  const allFiles: string[] = [];
  const allPruneDirs: string[] = [];
  for (const storeDir of storeDirs) {
    const { files, pruneDirs } = await collectTrackedStoreEntries(storeDir);
    allFiles.push(...files);
    allPruneDirs.push(...pruneDirs);
  }

  const removedFiles = await unlinkTrackedFiles(allFiles, onProgress);
  for (const dir of allPruneDirs) {
    await rmdirIfEmpty(dir);
  }
  if (scope === "per-game") {
    await rmdirIfEmpty(path.join(resolvedBase, "games"));
  }
  await rmdirIfEmpty(resolvedBase);

  const { leftoverPaths, leftoverCount } = await findLeftoverPoolEntries(
    resolvedBase,
    scope,
    gameIds,
  );
  return {
    removedFiles,
    leftoverPaths,
    leftoverCount,
  };
}
