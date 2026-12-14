import {
  reserveCasStoreMutation,
  ownsCasStoreMutation,
} from "./store-mutation";
import { createHash } from "node:crypto";
import { readReferencedCasStats } from "./referenced-stats";
import { readCasDiskStats, type CasDiskStats } from "./disk-stats";
import { readCasProcessLines } from "./process-lines";
import type { CasMaintenanceProgress } from "~/utils/cas-maintenance-progress";
import { isCasRefName } from "~/utils/archive-parts";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { LibraryBackend } from "~/prisma/client/enums";
import { systemConfig } from "../config/sys-conf";
import prisma from "../db/database";
import libraryManager from "../library";
import {
  CasLibraryProvider,
  type CasLibraryScope,
} from "../library/providers/cas";
import { logger } from "../logging";
import {
  deleteAllCasDbRowsForGame,
  deleteStagedUploadRow,
  getCachedCasStats,
  casStoreRevision,
  listCasGameState,
  listExpiredStagedUploads,
  upsertCachedCasStats,
  upsertCasSnapshot,
  upsertCasTag,
  upsertCasTrack,
  addSnapshotToCasTrack,
} from "./db";

export type { CasDiskStats } from "./disk-stats";

const HASH_RE = /^[0-9a-f]{64}$/;
const GAME_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function validateCasHash(hash: string): string {
  if (!HASH_RE.test(hash)) {
    throw createError({
      statusCode: 400,
      message: "Invalid BLAKE3 hash parameter",
    });
  }
  return hash;
}

export function validateGameId(gameId: string): string {
  if (!GAME_ID_RE.test(gameId)) {
    throw createError({
      statusCode: 400,
      message: "Invalid game ID parameter",
    });
  }
  return gameId;
}

export function validateRefName(name: string): string {
  if (!isCasRefName(name)) {
    throw createError({
      statusCode: 400,
      message:
        "Invalid track/tag name (allowed: letters, digits, . _ : / -; no '..')",
    });
  }
  return name;
}

/** Root directory for CAS storage, completely outside upstream's LIBRARY scan path. */
export function getCasRootDir(): string {
  return (
    process.env.DROP_CAS_DIR ?? path.join(systemConfig.getDataFolder(), "cas")
  );
}

export interface ResolvedCasLocation {
  storeDir: string;
  scope: CasLibraryScope;
  libraryId: string | null;
}

/**
 * Resolve the CAS store directory and deduplication scope for `gameId`.
 *
 * - `LibraryBackend.ContentAddressableStorage`       -> `<library.baseDir>/games/<gameId>` (per-game isolated pool)
 * - `LibraryBackend.SharedContentAddressableStorage` -> `<library.baseDir>/shared` (shared library pool)
 * - Otherwise (legacy library fallback): `<DROP_CAS_DIR>/games/<gameId>`
 */
export async function resolveGameCasLocation(
  gameId: string,
): Promise<ResolvedCasLocation> {
  validateGameId(gameId);
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: {
      libraryId: true,
      library: { select: { id: true, backend: true, options: true } },
    },
  });

  if (
    game?.library?.backend === LibraryBackend.ContentAddressableStorage ||
    game?.library?.backend === LibraryBackend.SharedContentAddressableStorage
  ) {
    const scope: CasLibraryScope =
      game.library.backend === LibraryBackend.SharedContentAddressableStorage
        ? "shared"
        : "per-game";
    const provider = libraryManager.getLibrary(game.library.id);
    const baseDir =
      provider instanceof CasLibraryProvider
        ? provider.getBaseDir()
        : (game.library.options as { baseDir?: string })?.baseDir;

    if (baseDir) {
      const storeDir =
        scope === "shared"
          ? path.join(baseDir, "shared")
          : path.join(baseDir, "games", gameId);
      return { storeDir, scope, libraryId: game.library.id };
    }
  }

  return {
    storeDir: path.join(getCasRootDir(), "games", gameId),
    scope: "per-game",
    libraryId: null,
  };
}

/** Resolve a configured shared pool without accepting arbitrary filesystem paths. */
export async function resolveSharedCasLibrary(libraryId: string) {
  validateGameId(libraryId);
  const library = await prisma.library.findUnique({ where: { id: libraryId } });
  if (!library)
    throw createError({ statusCode: 404, message: "Library not found" });
  if (library.backend !== LibraryBackend.SharedContentAddressableStorage)
    throw createError({
      statusCode: 400,
      message: "Library-wide cleanup requires a shared CAS library",
    });
  const provider = libraryManager.getLibrary(library.id);
  const baseDir =
    provider instanceof CasLibraryProvider
      ? provider.getBaseDir()
      : (library.options as { baseDir?: string })?.baseDir;
  if (!baseDir)
    throw createError({
      statusCode: 400,
      message: "CAS library has no configured storage directory",
    });
  return {
    id: library.id,
    name: library.name,
    storeDir: path.join(baseDir, "shared"),
  };
}

export async function resolveGameCasDir(gameId: string): Promise<string> {
  const loc = await resolveGameCasLocation(gameId);
  return loc.storeDir;
}

export function getGameCasDir(gameId: string): string {
  validateGameId(gameId);
  return path.join(getCasRootDir(), "games", gameId);
}

export function getStagingRootDir(): string {
  return path.join(getCasRootDir(), "_staging");
}

/** Resolve the `downpour` CLI binary used for heavy Rust CAS operations. */
export function resolveDownpourBin(): string {
  if (process.env.DROP_DOWNPOUR_BIN) {
    return process.env.DROP_DOWNPOUR_BIN;
  }
  const candidates = [
    path.resolve(process.cwd(), "../cli/target/release/downpour"),
    path.resolve(process.cwd(), "../cli/target/debug/downpour"),
    "/usr/local/bin/downpour",
    "downpour",
  ];
  for (const cand of candidates) {
    if (cand === "downpour" || fs.existsSync(cand)) {
      return cand;
    }
  }
  return "downpour";
}

type GameCasStats = CasDiskStats & { storageScope: "store" | "referenced" };
async function statsContext(gameId: string) {
  const location = await resolveGameCasLocation(gameId);
  const storePath = await canonicalStorePath(location.storeDir);
  const { snapshots } = await listCasGameState(gameId);
  const revision = await casStoreRevision(storePath);
  const basis = createHash("sha256")
    .update(
      JSON.stringify({
        version: 1,
        storePath,
        revision,
        scope: location.scope,
        snapshots: snapshots.map((s) => [s.treeHash, s.totalSize]).sort(),
      }),
    )
    .digest("hex");
  return { ...location, storePath, snapshots, revision, basis };
}
async function computeGameStats(
  context: Awaited<ReturnType<typeof statsContext>>,
  report?: (update: CasMaintenanceProgress) => void,
): Promise<GameCasStats> {
  const stats =
    context.scope === "shared"
      ? await readReferencedCasStats(
          context.storeDir,
          context.snapshots,
          report,
        )
      : await readCasDiskStats(context.storeDir, report);
  stats.snapshotCount = context.snapshots.length;
  stats.logicalBytes = context.snapshots.reduce(
    (sum, snapshot) => sum + snapshot.totalSize,
    0,
  );
  return {
    ...stats,
    storageScope: context.scope === "shared" ? "referenced" : "store",
  };
}
async function computeAndCacheGameStats(
  gameId: string,
  context: Awaited<ReturnType<typeof statsContext>>,
  report?: (update: CasMaintenanceProgress) => void,
) {
  const stats = await computeGameStats(context, report);
  report?.({ phase: "stats.save", completed: 0, total: 1 });
  // A concurrent store mutation makes this result unsuitable for caching.
  if ((await casStoreRevision(context.storePath)) === context.revision)
    await upsertCachedCasStats(gameId, stats, context.basis);
  report?.({ phase: "stats.save", completed: 1, total: 1 });
  return stats;
}
export async function refreshGameCasStats(
  gameId: string,
  report?: (update: CasMaintenanceProgress) => void,
): Promise<GameCasStats> {
  return computeAndCacheGameStats(gameId, await statsContext(gameId), report);
}
/** Cached values are valid only for this membership, store and storage generation. */
export async function getOrComputeGameCasStats(
  gameId: string,
): Promise<GameCasStats> {
  const context = await statsContext(gameId);
  const cached = await getCachedCasStats(gameId, context.basis);
  if (cached)
    return {
      ...cached,
      storageScope: context.scope === "shared" ? "referenced" : "store",
    };
  return computeAndCacheGameStats(gameId, context);
}
export async function readGameCasStats(
  gameId: string,
  report?: (update: CasMaintenanceProgress) => void,
): Promise<GameCasStats> {
  return computeGameStats(await statsContext(gameId), report);
}

/** Read and decompress a `TreeManifest` JSON from disk. */
export async function readCasTreeJson(
  gameId: string,
  treeHash: string,
): Promise<Buffer> {
  validateCasHash(treeHash);
  const p = path.join(
    await resolveGameCasDir(gameId),
    "trees",
    treeHash.slice(0, 2),
    `${treeHash}.json.zst`,
  );
  if (!fs.existsSync(p)) {
    throw createError({ statusCode: 404, message: "CAS tree not found" });
  }
  const compressed = await fsp.readFile(p);
  return zlib.zstdDecompressSync(compressed);
}

/** Read and decompress a `FileRecipeRecord` JSON from disk. */
export async function readCasRecipeJson(
  gameId: string,
  fileHash: string,
): Promise<Buffer> {
  validateCasHash(fileHash);
  const p = path.join(
    await resolveGameCasDir(gameId),
    "recipes",
    fileHash.slice(0, 2),
    `${fileHash}.json.zst`,
  );
  if (!fs.existsSync(p)) {
    throw createError({ statusCode: 404, message: "CAS recipe not found" });
  }
  const compressed = await fsp.readFile(p);
  return zlib.zstdDecompressSync(compressed);
}

/** Resolve path to an immutable framed CAS object on disk. */
export async function resolveCasObjectPath(
  gameId: string,
  objectHash: string,
): Promise<string> {
  validateCasHash(objectHash);
  const p = path.join(
    await resolveGameCasDir(gameId),
    "objects",
    objectHash.slice(0, 2),
    objectHash.slice(2, 4),
    objectHash,
  );
  if (!fs.existsSync(p)) {
    throw createError({ statusCode: 404, message: "CAS object not found" });
  }
  return p;
}

/** Check available free bytes on the filesystem containing `targetDir`. */
export async function getAvailableDiskBytes(
  targetDir: string,
): Promise<number> {
  await fsp.mkdir(targetDir, { recursive: true });
  const stat = await fsp.statfs(targetDir);
  return Number(stat.bavail) * Number(stat.bsize);
}

interface ActiveCasRun {
  gameId?: string;
  libraryId?: string;
  taskRef: { id?: string };
  child: ChildProcess;
  cancelled: boolean;
}

const activeCasRuns = new Set<ActiveCasRun>();

/** Cancel a running CAS child process belonging to `gameId` and `taskId`. */
export function cancelCasTask(gameId: string, taskId: string): boolean {
  for (const run of activeCasRuns) {
    if (run.gameId === gameId && run.taskRef.id === taskId) {
      run.cancelled = true;
      run.child.kill("SIGTERM");
      return true;
    }
  }
  return false;
}

export async function canonicalStorePath(dir: string) {
  return fsp.realpath(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return path.resolve(dir);
  });
}
function reserveWriter(storePath: string) {
  const release = reserveCasStoreMutation(storePath);
  if (!release)
    throw createError({
      statusCode: 409,
      message:
        "This CAS store is busy with another upload or maintenance operation. Try again after it finishes.",
    });
  return release;
}
/** Reserve before database changes as well as filesystem mutation. */
export async function withCasStoreMutation<T>(
  dir: string,
  run: (reservation: () => void) => Promise<T>,
): Promise<T> {
  const release = reserveWriter(await canonicalStorePath(dir));
  try {
    return await run(release);
  } finally {
    release();
  }
}

/** Spawn `downpour cas ...` safely with argument arrays (never a shell). */
export async function runDownpourCas(
  args: string[],
  onOutput: (line: string) => void,
  context?: {
    gameId?: string;
    libraryId?: string;
    storeReservation?: () => void;
    taskRef: { id?: string };
  },
  input?: string,
): Promise<string[]> {
  const mutates =
    ["ingest", "gc", "repack", "delete-snapshot"].includes(args[0]!) ||
    args.includes("--rebuild-refs");
  const storeIndex = args.indexOf("--store");
  const store = mutates && storeIndex >= 0 ? args[storeIndex + 1] : undefined;
  const storePath = store ? await canonicalStorePath(store) : undefined;
  const inherited = context?.storeReservation;
  if (inherited && (!storePath || !ownsCasStoreMutation(storePath, inherited)))
    throw new Error("Invalid CAS writer reservation");
  const release =
    storePath && !inherited ? reserveWriter(storePath) : undefined;
  try {
    if (storePath) await casStoreRevision(storePath, true);
    return await new Promise<string[]>((resolve, reject) => {
      const bin = resolveDownpourBin();
      const child = spawn(bin, ["cas", ...args], {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });

      // Keep the reservation until the child exits, including stream failure paths.
      let streamError: Error | undefined;
      const stopOnStreamError = (error: Error) => {
        streamError = error;
        child.kill("SIGTERM");
      };
      // Password input never enters process arguments, environment, task data or logs.
      child.stdin.on("error", stopOnStreamError);
      child.stdin.end(input);

      const activeRun: ActiveCasRun | null = context
        ? {
            gameId: context.gameId,
            libraryId: context.libraryId,
            taskRef: context.taskRef,
            child,
            cancelled: false,
          }
        : null;
      if (activeRun) activeCasRuns.add(activeRun);

      const lines: string[] = [];
      const handleLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        lines.push(trimmed);
        onOutput(trimmed);
      };
      readCasProcessLines(child.stdout, handleLine).on(
        "error",
        stopOnStreamError,
      );
      readCasProcessLines(child.stderr, handleLine).on(
        "error",
        stopOnStreamError,
      );

      child.on("error", (err) => {
        if (activeRun) activeCasRuns.delete(activeRun);
        reject(
          new Error(
            `Failed to launch downpour binary '${bin}': ${err.message}`,
          ),
        );
      });

      child.on("close", (code) => {
        if (activeRun) activeCasRuns.delete(activeRun);
        if (activeRun?.cancelled) {
          reject(new Error("Task cancelled by user"));
        } else if (streamError) {
          reject(streamError);
        } else if (code === 0) {
          resolve(lines);
        } else {
          reject(
            new Error(
              `downpour cas exited with code ${code}: ${lines.slice(-5).join(" | ")}`,
            ),
          );
        }
      });
    });
  } finally {
    try {
      if (storePath) await casStoreRevision(storePath, true);
    } finally {
      release?.();
    }
  }
}

/** Sync `refs.json` from a per-game CAS directory into `drop_cas.*` tables. */
export async function syncGameRefsToDb(
  gameId: string,
  onlyTreeHash?: string,
  extraRefs?: { track?: string; tags?: string[]; advanceTrackHead?: boolean },
): Promise<void> {
  const loc = await resolveGameCasLocation(gameId);
  const refsPath = path.join(loc.storeDir, "refs.json");
  if (!fs.existsSync(refsPath)) return;

  const refs = JSON.parse(await fsp.readFile(refsPath, "utf8")) as {
    snapshots?: Record<
      string,
      {
        tree_hash: string;
        source_name?: string | null;
        total_size: number;
        file_count: number;
      }
    >;
    tracks?: Record<string, string>;
    tags?: Record<string, string>;
  };

  if (loc.scope === "shared") {
    // In a shared CAS pool, only sync the newly ingested snapshot + explicit refs for this game
    if (onlyTreeHash) {
      const snap = refs.snapshots?.[onlyTreeHash];
      if (snap) {
        await upsertCasSnapshot({
          treeHash: snap.tree_hash,
          gameId,
          sourceName: snap.source_name ?? null,
          totalSize: Number(snap.total_size) || 0,
          fileCount: Number(snap.file_count) || 0,
        });
      }
      if (extraRefs?.track) {
        if (extraRefs.advanceTrackHead)
          await upsertCasTrack(gameId, extraRefs.track, onlyTreeHash);
        else await addSnapshotToCasTrack(gameId, extraRefs.track, onlyTreeHash);
      }
      for (const tag of extraRefs?.tags ?? []) {
        await upsertCasTag(gameId, tag, onlyTreeHash);
      }
    }
    return;
  }

  for (const snap of Object.values(refs.snapshots ?? {})) {
    await upsertCasSnapshot({
      treeHash: snap.tree_hash,
      gameId,
      sourceName: snap.source_name ?? null,
      totalSize: Number(snap.total_size) || 0,
      fileCount: Number(snap.file_count) || 0,
    });
  }
  for (const [name, headHash] of Object.entries(refs.tracks ?? {})) {
    await upsertCasTrack(gameId, name, headHash);
  }
  if (onlyTreeHash && extraRefs?.track && !extraRefs.advanceTrackHead)
    await addSnapshotToCasTrack(gameId, extraRefs.track, onlyTreeHash);
  for (const [name, treeHash] of Object.entries(refs.tags ?? {})) {
    await upsertCasTag(gameId, name, treeHash);
  }
}

/**
 * Inspect a snapshot's `TreeManifest` to suggest candidate launch executables
 * (`.exe`, `.sh`, `.AppImage`, `.x86_64`, or unix-executable files), sorted
 * with shallowest paths first.
 */
export async function detectCasExecutables(
  gameId: string,
  treeHash: string,
): Promise<string[]> {
  try {
    const raw = await readCasTreeJson(gameId, treeHash);
    const parsed = JSON.parse(raw.toString("utf8")) as {
      files?: Array<{ path: string; executable?: boolean }>;
    };
    const candidates: Array<{ depth: number; path: string }> = [];
    for (const f of parsed.files ?? []) {
      const p = f.path;
      const lower = p.toLowerCase();
      const depth = p.split("/").length;
      if (depth > 4) continue;
      const isExec =
        lower.endsWith(".exe") ||
        lower.endsWith(".sh") ||
        lower.endsWith(".appimage") ||
        lower.endsWith(".x86_64") ||
        Boolean(f.executable);
      if (isExec) {
        candidates.push({ depth, path: p });
      }
    }
    candidates.sort(
      (a, b) => a.depth - b.depth || a.path.localeCompare(b.path),
    );
    return candidates.slice(0, 60).map((c) => c.path);
  } catch {
    return [];
  }
}

/** Sweep expired staged upload archives (> 48h old) on startup. */
export async function sweepExpiredStagedUploads(ttlHours = 48): Promise<void> {
  try {
    const expired = await listExpiredStagedUploads(ttlHours);
    for (const row of expired) {
      try {
        await fsp.rm(path.dirname(row.staged_path), {
          recursive: true,
          force: true,
        });
      } catch (err) {
        logger.warn(
          `[CAS] failed to remove expired staged upload ${row.upload_id}: ${err}`,
        );
      }
      await deleteStagedUploadRow(row.upload_id);
    }
  } catch (err) {
    logger.warn(`[CAS] staged upload sweep skipped: ${err}`);
  }
}

/**
 * Permanently remove all CAS database rows, staged uploads, and stored CAS
 * files belonging to `gameId`.
 *
 * - For `ContentAddressableStorage` (per-game), removes `<baseDir>/games/<gameId>`.
 * - For `SharedContentAddressableStorage`, removes this game's namespaced refs
 *   and any snapshots not referenced by another game, then runs `gc` to reclaim
 *   unreferenced objects.
 */
export async function deleteCasGameData(gameId: string): Promise<void> {
  try {
    validateGameId(gameId);
  } catch {
    return;
  }

  let loc: ResolvedCasLocation;
  try {
    loc = await resolveGameCasLocation(gameId);
  } catch {
    return;
  }

  // 1. Remove any staged upload directories belonging to this game.
  try {
    const staged = await prisma.$queryRawUnsafe<
      Array<{ upload_id: string; staged_path: string }>
    >(
      `SELECT upload_id, staged_path FROM drop_cas.staged_uploads WHERE game_id = $1`,
      gameId,
    );
    for (const row of staged) {
      try {
        await fsp.rm(path.dirname(row.staged_path), {
          recursive: true,
          force: true,
        });
      } catch (err) {
        logger.warn(
          `[CAS] failed to remove staged upload ${row.upload_id} during game delete: ${err}`,
        );
      }
    }
  } catch (err) {
    logger.warn(
      `[CAS] staged upload cleanup during game delete failed: ${err}`,
    );
  }

  // 2. Capture this game's snapshots before wiping DB rows (needed for shared pool cleanup).
  const gameSnaps = await prisma
    .$queryRawUnsafe<
      Array<{ tree_hash: string }>
    >(`SELECT tree_hash FROM drop_cas.snapshots WHERE game_id = $1`, gameId)
    .catch(() => [] as Array<{ tree_hash: string }>);

  // 3. Delete all `drop_cas.*` rows for this game.
  await deleteAllCasDbRowsForGame(gameId).catch((err) => {
    logger.warn(`[CAS] failed to delete DB rows for game ${gameId}: ${err}`);
  });

  // 4. Clean up on-disk CAS store.
  if (!fs.existsSync(loc.storeDir)) return;

  if (loc.scope === "per-game") {
    // Safety check: only ever remove a leaf directory named exactly `gameId` inside `games/`.
    if (
      path.basename(loc.storeDir) === gameId &&
      path.basename(path.dirname(loc.storeDir)) === "games"
    ) {
      await fsp
        .rm(loc.storeDir, { recursive: true, force: true })
        .catch((err) => {
          logger.warn(
            `[CAS] failed to remove per-game store ${loc.storeDir}: ${err}`,
          );
        });
    }
    return;
  }

  // Shared CAS: remove this game's namespaced refs from refs.json and delete trees
  // that are no longer referenced by any other game, then run GC.
  const refsPath = path.join(loc.storeDir, "refs.json");
  if (fs.existsSync(refsPath)) {
    try {
      const raw = await fsp.readFile(refsPath, "utf8");
      const refs = JSON.parse(raw) as {
        tracks?: Record<string, string>;
        tags?: Record<string, string>;
        snapshots?: Record<string, unknown>;
      };
      const prefix = `${gameId}__`;
      if (refs.tracks) {
        for (const k of Object.keys(refs.tracks)) {
          if (k.startsWith(prefix)) delete refs.tracks[k];
        }
      }
      if (refs.tags) {
        for (const k of Object.keys(refs.tags)) {
          if (k.startsWith(prefix)) delete refs.tags[k];
        }
      }
      await fsp.writeFile(refsPath, JSON.stringify(refs, null, 2), "utf8");
    } catch (err) {
      logger.warn(
        `[CAS] failed to prune shared refs.json for deleted game ${gameId}: ${err}`,
      );
    }
  }

  let deletedAnyTree = false;
  for (const { tree_hash } of gameSnaps) {
    const remaining = await prisma
      .$queryRawUnsafe<
        Array<{ cnt: string }>
      >(`SELECT COUNT(*)::text AS cnt FROM drop_cas.snapshots WHERE tree_hash = $1`, tree_hash)
      .catch(() => [{ cnt: "1" }]);
    if (Number(remaining[0]?.cnt ?? "0") === 0) {
      await runDownpourCas(
        ["delete-snapshot", tree_hash, "--store", loc.storeDir],
        () => {},
      ).catch((err) => {
        logger.warn(
          `[CAS] failed to delete shared snapshot ${tree_hash} for game ${gameId}: ${err}`,
        );
      });
      deletedAnyTree = true;
    }
  }

  if (deletedAnyTree) {
    await runDownpourCas(["gc", "--store", loc.storeDir], () => {}).catch(
      (err) => {
        logger.warn(
          `[CAS] shared store GC after deleting game ${gameId} failed: ${err}`,
        );
      },
    );
  }
}
