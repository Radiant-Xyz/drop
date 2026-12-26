import { libraryStorageBasis } from "./library-storage-cache";
import { casStoreRefName } from "~/utils/cas-store-ref";
import { physicalStoreIdentity } from "./store-identity";
import { removeCasStoreFiles, rmdirIfEmpty } from "./pool-removal";
import { withUploadLock } from "~/utils/upload-lock";
import { openCasWriterSession } from "./writer-session";
import {
  bindCasStoreMutation,
  reserveCasStoreMutation,
  ownsCasStoreMutation,
} from "./store-mutation";
import { createHash } from "node:crypto";
import { readReferencedCasStats } from "./referenced-stats";
import { readCasDiskStats, type CasDiskStats } from "./disk-stats";
import { readCasProcessLines } from "./process-lines";
import {
  casMaintenanceReporter,
  statsProgressStages,
  type CasMaintenanceProgress,
} from "~/utils/cas-maintenance-progress";
import { isCasRefName } from "~/utils/archive-parts";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { readCasMetadata } from "./metadata";
import { casTransferLimits } from "~/utils/cas-transfer-limits";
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
  getLatestCachedCasStats,
  casStoreRevision,
  listCasGameState,
  listExpiredStagedUploads,
  upsertCachedCasStats,
  upsertCasSnapshot,
  upsertCasTag,
  upsertCasTrack,
  addSnapshotToCasTrack,
  withCasGameTransaction,
} from "./db";

export { casStoreRefName, physicalStoreIdentity };
export type { CasDiskStats } from "./disk-stats";

const HASH_RE = /^[0-9a-f]{64}$/;
const GAME_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

export function validateCasHash(hash: unknown): string {
  if (typeof hash !== "string" || !HASH_RE.test(hash)) {
    throw createError({
      statusCode: 400,
      message: "Invalid BLAKE3 hash parameter",
    });
  }
  return hash;
}

export function validateGameId(gameId: unknown): string {
  if (typeof gameId !== "string" || !GAME_ID_RE.test(gameId)) {
    throw createError({
      statusCode: 400,
      message: "Invalid game ID parameter",
    });
  }
  return gameId;
}

export function validateRefName(name: unknown): string {
  if (typeof name !== "string" || !isCasRefName(name)) {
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
  if (!game) throw createError({ statusCode: 404, message: "Game not found" });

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
  const generation = await libraryStorageBasis(storePath, true);
  const revision = await casStoreRevision(storePath);
  const basis = createHash("sha256")
    .update(
      JSON.stringify({
        version: 2,
        storePath,
        generation: generation.basis,
        revision,
        scope: location.scope,
        snapshots: snapshots.map((s) => [s.treeHash, s.totalSize]).sort(),
      }),
    )
    .digest("hex");
  return {
    ...location,
    storePath,
    snapshots,
    revision,
    basis,
    stable: generation.stable,
  };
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
  const after = await statsContext(gameId);
  if (context.stable && after.stable && after.basis === context.basis)
    await upsertCachedCasStats(gameId, stats, context.basis);
  report?.({ phase: "stats.save", completed: 1, total: 1 });
  return stats;
}
type InFlightGameStats = {
  promise: Promise<GameCasStats>;
  progress: CasMaintenanceProgress | null;
};

const inFlightGameStats = new Map<string, InFlightGameStats>();

function computeAndCacheGameStatsCoalesced(
  gameId: string,
  context: Awaited<ReturnType<typeof statsContext>>,
): InFlightGameStats {
  const key = `${gameId}:${context.basis}`;
  const existing = inFlightGameStats.get(key);
  if (existing) return existing;

  const entry: InFlightGameStats = {
    promise: Promise.resolve({
      snapshotCount: 0,
      objectCount: 0,
      storedBytes: 0,
      logicalBytes: 0,
      recipeCounts: { whole: 0, chunked: 0, delta: 0 },
      storageScope: context.scope === "shared" ? "referenced" : "store",
    }),
    progress: null,
  };
  const report = casMaintenanceReporter(
    (update) => {
      entry.progress = update;
    },
    undefined,
    statsProgressStages,
  );
  entry.promise = computeAndCacheGameStats(gameId, context, report).finally(
    () => {
      if (inFlightGameStats.get(key) === entry) {
        inFlightGameStats.delete(key);
      }
    },
  );
  inFlightGameStats.set(key, entry);
  return entry;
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
  if (cached && context.stable)
    return {
      ...cached,
      storageScope: context.scope === "shared" ? "referenced" : "store",
    };
  return computeAndCacheGameStatsCoalesced(gameId, context).promise;
}
export async function getGameCasStatsNonBlocking(gameId: string): Promise<{
  stats: GameCasStats;
  refreshing: boolean;
  progress: CasMaintenanceProgress | null;
}> {
  const context = await statsContext(gameId);
  const storageScope =
    context.scope === "shared" ? ("referenced" as const) : ("store" as const);
  const cached = await getCachedCasStats(gameId, context.basis);
  if (cached && context.stable) {
    return {
      stats: { ...cached, storageScope },
      refreshing: false,
      progress: null,
    };
  }

  const entry = computeAndCacheGameStatsCoalesced(gameId, context);
  void entry.promise.catch((error) => {
    logger.warn(`[CAS] background stats scan failed for ${gameId}: ${error}`);
  });

  const latest = await getLatestCachedCasStats(gameId);
  const logicalBytes = context.snapshots.reduce(
    (sum, snapshot) => sum + snapshot.totalSize,
    0,
  );
  return {
    stats: {
      snapshotCount: context.snapshots.length,
      objectCount: latest?.objectCount ?? 0,
      storedBytes: latest?.storedBytes ?? 0,
      logicalBytes,
      recipeCounts: latest?.recipeCounts ?? { whole: 0, chunked: 0, delta: 0 },
      storageScope,
    },
    refreshing: true,
    progress: entry.progress,
  };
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
  return readCasMetadata(p, casTransferLimits.tree_json_bytes);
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

export function assertCasSourceIdle(libraryId: string, games: Set<string>) {
  for (const run of activeCasRuns) {
    if (run.libraryId === libraryId || (run.gameId && games.has(run.gameId)))
      throw createError({
        statusCode: 409,
        message: "Wait for running CAS tasks before removing this library.",
      });
  }
}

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
type WriterSession = Awaited<ReturnType<typeof openCasWriterSession>>;
const writerSessions = new WeakMap<() => void, WriterSession>();
const writerIdentities = new WeakMap<() => void, string>();
const writerOperations = new Set<{
  session?: WriterSession;
  finished: Promise<void>;
}>();
let writersClosing = false;

/** Reserve before database changes, and hold the OS lease through publication. */
export async function withCasStoreMutation<T>(
  dir: string,
  run: (reservation: () => void) => Promise<T>,
  wait = false,
): Promise<T> {
  if (writersClosing) throw new Error("CAS writers are shutting down");
  const storePath = await canonicalStorePath(dir);
  const release = reserveWriter(storePath);
  let finish!: () => void;
  const operation: { session?: WriterSession; finished: Promise<void> } = {
    finished: new Promise<void>((resolve) => {
      finish = resolve;
    }),
  };
  writerOperations.add(operation);
  try {
    const session = await openCasWriterSession(resolveDownpourBin(), dir, wait);
    operation.session = session;
    const identity = await physicalStoreIdentity(dir);
    if (!bindCasStoreMutation(identity, release))
      throw createError({ statusCode: 409, message: "CAS store is busy" });
    writerIdentities.set(release, identity);
    writerSessions.set(release, session);
    if (writersClosing) throw new Error("CAS writers are shutting down");
    await casStoreRevision(storePath, true);
    return await run(release);
  } finally {
    try {
      await operation.session?.close();
      if (operation.session) await casStoreRevision(storePath, true);
    } finally {
      writerSessions.delete(release);
      writerIdentities.delete(release);
      release();
      writerOperations.delete(operation);
      finish();
    }
  }
}

/** Kill only commands, then await each complete operation. An idle helper still
 * protects DB publication; do not drop its lease in the middle of that phase. */
export async function shutdownCasWriters() {
  writersClosing = true;
  const operations = [...writerOperations];
  for (const { session } of operations)
    if (session?.running) session.child.kill("SIGTERM");
  await Promise.all(operations.map((operation) => operation.finished));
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
    [
      "ingest",
      "gc",
      "repack",
      "delete-snapshot",
      "delete-ref",
      "tag",
      "track",
    ].includes(args[0]!) || args.includes("--rebuild-refs");
  const storeIndex = args.indexOf("--store");
  const store = storeIndex >= 0 ? args[storeIndex + 1] : undefined;
  const inherited = context?.storeReservation;
  if (mutates && !inherited) {
    if (!store) throw new Error("CAS mutation requires a store");
    return withCasStoreMutation(store, (storeReservation) =>
      runDownpourCas(
        args,
        onOutput,
        {
          ...context,
          taskRef: context?.taskRef ?? {},
          storeReservation,
        },
        input,
      ),
    );
  }
  if (inherited) {
    const storePath = store ? await canonicalStorePath(store) : undefined;
    const session = writerSessions.get(inherited);
    if (
      !session ||
      !storePath ||
      !ownsCasStoreMutation(storePath, inherited) ||
      writerIdentities.get(inherited) !== (await physicalStoreIdentity(store!))
    )
      throw new Error("Invalid CAS writer reservation");
    const activeRun: ActiveCasRun = {
      gameId: context?.gameId,
      libraryId: context?.libraryId,
      taskRef: context!.taskRef,
      child: session.child,
      cancelled: false,
    };
    activeCasRuns.add(activeRun);
    try {
      return await session.run(args, input, onOutput);
    } catch (error) {
      if (activeRun.cancelled) throw new Error("Task cancelled by user");
      throw error;
    } finally {
      activeCasRuns.delete(activeRun);
    }
  }
  // Read-only standalone commands do not acquire a writer lease.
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
        new Error(`Failed to launch downpour binary '${bin}': ${err.message}`),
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
}

const importedRefs = new Map<string, string>();
async function refsFingerprint(file: string) {
  try {
    const st = await fsp.stat(file, { bigint: true });
    return JSON.stringify([
      file,
      String(st.dev),
      String(st.ino),
      String(st.size),
      String(st.mtimeNs),
      String(st.ctimeNs),
    ]);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Import only while owning both the physical pool and game publication. */
export async function syncGameRefsToDb(
  gameId: string,
  onlyTreeHash?: string,
  extraRefs?: { track?: string; tags?: string[]; advanceTrackHead?: boolean },
  inherited?: () => void,
): Promise<void> {
  const loc = await resolveGameCasLocation(gameId);
  if (loc.scope === "shared" && !onlyTreeHash) return;
  const refsPath = path.join(loc.storeDir, "refs.json");
  const fingerprint = await refsFingerprint(refsPath);
  if (
    !onlyTreeHash &&
    (!fingerprint || importedRefs.get(gameId) === fingerprint)
  )
    return;
  let publishing = false;
  const publish = async (reservation: () => void) => {
    publishing = true;
    const current = await resolveGameCasLocation(gameId);
    if (
      (await physicalStoreIdentity(current.storeDir)) !==
      writerIdentities.get(reservation)
    )
      throw new Error("CAS source changed before reference publication");
    await withCasGameTransaction(gameId, async (tx) => {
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
          if (!snap)
            throw new Error("Ingested snapshot is missing from CAS refs");
          if (snap) {
            await upsertCasSnapshot(
              {
                treeHash: snap.tree_hash,
                gameId,
                sourceName: snap.source_name ?? null,
                totalSize: Number(snap.total_size) || 0,
                fileCount: Number(snap.file_count) || 0,
              },
              tx,
            );
          }
          if (extraRefs?.track) {
            if (extraRefs.advanceTrackHead)
              await upsertCasTrack(gameId, extraRefs.track, onlyTreeHash, tx);
            else
              await addSnapshotToCasTrack(
                gameId,
                extraRefs.track,
                onlyTreeHash,
                tx,
              );
          }
          for (const tag of extraRefs?.tags ?? []) {
            await upsertCasTag(gameId, tag, onlyTreeHash, tx);
          }
        }
        return;
      }

      for (const snap of Object.values(refs.snapshots ?? {})) {
        await upsertCasSnapshot(
          {
            treeHash: snap.tree_hash,
            gameId,
            sourceName: snap.source_name ?? null,
            totalSize: Number(snap.total_size) || 0,
            fileCount: Number(snap.file_count) || 0,
          },
          tx,
        );
      }
      for (const [name, headHash] of Object.entries(refs.tracks ?? {})) {
        await upsertCasTrack(gameId, name, headHash, tx);
      }
      if (onlyTreeHash && extraRefs?.track && !extraRefs.advanceTrackHead)
        await addSnapshotToCasTrack(gameId, extraRefs.track, onlyTreeHash, tx);
      for (const [name, treeHash] of Object.entries(refs.tags ?? {})) {
        await upsertCasTag(gameId, name, treeHash, tx);
      }
    });
    const currentFingerprint = await refsFingerprint(refsPath);
    if (currentFingerprint) {
      importedRefs.delete(gameId);
      importedRefs.set(gameId, currentFingerprint);
      if (importedRefs.size > 256)
        importedRefs.delete(importedRefs.keys().next().value!);
    }
  };
  if (inherited) return publish(inherited);
  try {
    await withCasStoreMutation(loc.storeDir, publish);
  } catch (error) {
    if (publishing) throw error;
    // GET serves committed DB state if a local or external writer owns the pool.
    logger.warn(`[CAS] deferred refs import for ${gameId}: ${error}`);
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
export async function deleteCasGameData(
  gameId: string,
  removeGame?: () => Promise<void>,
): Promise<void> {
  validateGameId(gameId);
  const loc = await resolveGameCasLocation(gameId);
  const snapshots = await prisma.$queryRawUnsafe<Array<{ tree_hash: string }>>(
    `SELECT tree_hash FROM drop_cas.snapshots WHERE game_id = $1`,
    gameId,
  );
  // Ordinary Drop libraries with no CAS data need no pool or helper process.
  if (
    !loc.libraryId &&
    !fs.existsSync(loc.storeDir) &&
    snapshots.length === 0
  ) {
    await deleteAllCasDbRowsForGame(gameId);
    await removeGame?.();
    return;
  }
  await withCasStoreMutation(loc.storeDir, async (storeReservation) => {
    const snapshots = await prisma.$queryRawUnsafe<
      Array<{ tree_hash: string }>
    >(`SELECT tree_hash FROM drop_cas.snapshots WHERE game_id = $1`, gameId);
    const staged = await prisma.$queryRawUnsafe<
      Array<{ upload_id: string; staged_path: string }>
    >(
      `SELECT upload_id, staged_path FROM drop_cas.staged_uploads WHERE game_id = $1`,
      gameId,
    );
    const context = { gameId, taskRef: {}, storeReservation };
    if (loc.scope === "shared") {
      const state = await listCasGameState(gameId);
      for (const [kind, refs] of [
        ["track", state.tracks],
        ["tag", state.tags],
      ] as const) {
        for (const ref of refs) {
          await runDownpourCas(
            [
              "delete-ref",
              kind,
              casStoreRefName(gameId, ref.name, true),
              "--store",
              loc.storeDir,
            ],
            () => {},
            context,
          );
        }
      }
    }
    for (const { tree_hash } of snapshots) {
      const owners = await prisma.$queryRawUnsafe<Array<{ game_id: string }>>(
        `SELECT game_id FROM drop_cas.snapshots WHERE tree_hash = $1 AND game_id <> $2`,
        tree_hash,
        gameId,
      );
      const pool = await physicalStoreIdentity(loc.storeDir);
      let sharedOwner = false;
      for (const owner of owners) {
        const other = await resolveGameCasLocation(owner.game_id);
        if ((await physicalStoreIdentity(other.storeDir)) === pool)
          sharedOwner = true;
      }
      if (!sharedOwner)
        await runDownpourCas(
          ["delete-snapshot", tree_hash, "--store", loc.storeDir],
          () => {},
          context,
        );
    }
    for (const row of staged) {
      const directory = path.resolve(getStagingRootDir(), row.upload_id);
      if (
        !/^[0-9a-f-]{36}$/i.test(row.upload_id) ||
        path.resolve(path.dirname(row.staged_path)) !== directory
      )
        throw new Error(
          "Staged upload location does not match its ownership; no files were removed",
        );
      await withUploadLock(row.upload_id, async () => {
        await fsp.rm(directory, { recursive: true, force: true });
      });
    }
    await deleteAllCasDbRowsForGame(gameId);
    if (loc.scope === "per-game")
      await runDownpourCas(["gc", "--store", loc.storeDir], () => {}, context);
    // Shared payload reclamation remains an explicit library maintenance action.
    // Keep the reservation until the public game row is gone as well.
    await removeGame?.();
  });

  if (
    loc.scope === "per-game" &&
    path.basename(loc.storeDir) === gameId &&
    path.basename(path.dirname(loc.storeDir)) === "games"
  ) {
    const storePath = await canonicalStorePath(loc.storeDir);
    const release = reserveCasStoreMutation(storePath);
    if (release) {
      try {
        await removeCasStoreFiles(loc.storeDir);
        await rmdirIfEmpty(path.dirname(loc.storeDir));
      } finally {
        release();
      }
    }
  }
}
