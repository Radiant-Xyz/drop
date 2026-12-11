import prisma from "../db/database";

export interface CasSnapshotRow {
  tree_hash: string;
  game_id: string;
  source_name: string | null;
  total_size: string; // BIGINT serialized as string by pg driver
  file_count: number;
  created_at: Date;
}

export interface CasTrackRow {
  game_id: string;
  name: string;
  head_tree_hash: string;
  updated_at: Date;
}

export interface CasTagRow {
  game_id: string;
  name: string;
  tree_hash: string;
  created_at: Date;
}

export interface CasStagedUploadRow {
  upload_id: string;
  game_id: string;
  filename: string;
  staged_path: string;
  size_bytes: string;
  status: string;
  created_at: Date;
}

let initialized = false;

/**
 * Initialize the isolated `drop_cas` PostgreSQL schema without touching
 * upstream Drop's `public` tables or `_prisma_migrations`.
 *
 * Switching back to upstream Drop silently hides CAS versions while leaving
 * all CAS tables and blobs 100% intact.
 */
export async function ensureCasSchema(): Promise<void> {
  if (initialized) return;

  await prisma.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS drop_cas;`);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.snapshots (
      tree_hash   TEXT PRIMARY KEY,
      game_id     TEXT NOT NULL,
      source_name TEXT,
      total_size  BIGINT NOT NULL,
      file_count  INTEGER NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_drop_cas_snapshots_game_id
      ON drop_cas.snapshots (game_id, created_at DESC);
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.tracks (
      game_id        TEXT NOT NULL,
      name           TEXT NOT NULL,
      head_tree_hash TEXT NOT NULL,
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, name)
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.tags (
      game_id    TEXT NOT NULL,
      name       TEXT NOT NULL,
      tree_hash  TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, name)
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.staged_uploads (
      upload_id   TEXT PRIMARY KEY,
      game_id     TEXT NOT NULL,
      filename    TEXT NOT NULL,
      staged_path TEXT NOT NULL,
      size_bytes  BIGINT NOT NULL,
      status      TEXT NOT NULL DEFAULT 'ready',
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.game_stats (
      game_id         TEXT PRIMARY KEY,
      snapshot_count  INTEGER NOT NULL DEFAULT 0,
      object_count    INTEGER NOT NULL DEFAULT 0,
      stored_bytes    BIGINT NOT NULL DEFAULT 0,
      logical_bytes   BIGINT NOT NULL DEFAULT 0,
      whole_recipes   INTEGER NOT NULL DEFAULT 0,
      chunked_recipes INTEGER NOT NULL DEFAULT 0,
      delta_recipes   INTEGER NOT NULL DEFAULT 0,
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.game_launches (
      launch_id       TEXT PRIMARY KEY,
      game_id         TEXT NOT NULL,
      name            TEXT NOT NULL,
      command         TEXT NOT NULL,
      platform        TEXT NOT NULL,
      umu_id_override TEXT,
      sort_order      INTEGER NOT NULL DEFAULT 0,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_drop_cas_game_launches_game_id
      ON drop_cas.game_launches (game_id, sort_order ASC);
  `);

  initialized = true;
}

export async function upsertCasSnapshot(input: {
  treeHash: string;
  gameId: string;
  sourceName: string | null;
  totalSize: number;
  fileCount: number;
}): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO drop_cas.snapshots (tree_hash, game_id, source_name, total_size, file_count)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (tree_hash) DO UPDATE SET
      source_name = COALESCE(EXCLUDED.source_name, drop_cas.snapshots.source_name),
      total_size  = EXCLUDED.total_size,
      file_count  = EXCLUDED.file_count
    `,
    input.treeHash,
    input.gameId,
    input.sourceName,
    input.totalSize,
    input.fileCount,
  );
}

export async function upsertCasTrack(
  gameId: string,
  name: string,
  headTreeHash: string,
): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO drop_cas.tracks (game_id, name, head_tree_hash, updated_at)
    VALUES ($1, $2, $3, now())
    ON CONFLICT (game_id, name) DO UPDATE SET
      head_tree_hash = EXCLUDED.head_tree_hash,
      updated_at     = now()
    `,
    gameId,
    name,
    headTreeHash,
  );
}

export async function deleteCasTrack(
  gameId: string,
  name: string,
): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `DELETE FROM drop_cas.tracks WHERE game_id = $1 AND name = $2`,
    gameId,
    name,
  );
}

export async function upsertCasTag(
  gameId: string,
  name: string,
  treeHash: string,
): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO drop_cas.tags (game_id, name, tree_hash, created_at)
    VALUES ($1, $2, $3, now())
    ON CONFLICT (game_id, name) DO UPDATE SET
      tree_hash  = EXCLUDED.tree_hash,
      created_at = now()
    `,
    gameId,
    name,
    treeHash,
  );
}

export async function deleteCasTag(
  gameId: string,
  name: string,
): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `DELETE FROM drop_cas.tags WHERE game_id = $1 AND name = $2`,
    gameId,
    name,
  );
}

export interface CasGameLaunchItem {
  launchId: string;
  name: string;
  command: string;
  platform: "Windows" | "Linux" | "macOS";
  umuIdOverride: string | null;
}

export async function listCasGameLaunches(
  gameId: string,
): Promise<CasGameLaunchItem[]> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      launch_id: string;
      name: string;
      command: string;
      platform: string;
      umu_id_override: string | null;
    }>
  >(
    `SELECT launch_id, name, command, platform, umu_id_override
     FROM drop_cas.game_launches
     WHERE game_id = $1
     ORDER BY sort_order ASC, created_at ASC`,
    gameId,
  );
  return rows.map((r) => ({
    launchId: r.launch_id,
    name: r.name,
    command: r.command,
    platform:
      r.platform === "Linux" || r.platform === "macOS" ? r.platform : "Windows",
    umuIdOverride: r.umu_id_override,
  }));
}

export async function replaceCasGameLaunches(
  gameId: string,
  launches: Array<{
    launchId: string;
    name: string;
    command: string;
    platform: "Windows" | "Linux" | "macOS";
    umuIdOverride?: string | null;
  }>,
): Promise<CasGameLaunchItem[]> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `DELETE FROM drop_cas.game_launches WHERE game_id = $1`,
    gameId,
  );
  for (let i = 0; i < launches.length; i++) {
    const l = launches[i];
    await prisma.$executeRawUnsafe(
      `
      INSERT INTO drop_cas.game_launches
        (launch_id, game_id, name, command, platform, umu_id_override, sort_order)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      `,
      l.launchId,
      gameId,
      l.name,
      l.command,
      l.platform,
      l.umuIdOverride ?? null,
      i,
    );
  }
  return listCasGameLaunches(gameId);
}

export async function listCasGameState(gameId: string): Promise<{
  snapshots: Array<{
    treeHash: string;
    sourceName: string | null;
    totalSize: number;
    fileCount: number;
    createdAt: string;
  }>;
  tracks: Array<{ name: string; headTreeHash: string; updatedAt: string }>;
  tags: Array<{ name: string; treeHash: string; createdAt: string }>;
  launches: CasGameLaunchItem[];
}> {
  await ensureCasSchema();

  const [snapshots, tracks, tags, launches] = await Promise.all([
    prisma.$queryRawUnsafe<CasSnapshotRow[]>(
      `SELECT tree_hash, game_id, source_name, total_size::text AS total_size, file_count, created_at
       FROM drop_cas.snapshots
       WHERE game_id = $1
       ORDER BY created_at DESC`,
      gameId,
    ),
    prisma.$queryRawUnsafe<CasTrackRow[]>(
      `SELECT game_id, name, head_tree_hash, updated_at
       FROM drop_cas.tracks
       WHERE game_id = $1
       ORDER BY name ASC`,
      gameId,
    ),
    prisma.$queryRawUnsafe<CasTagRow[]>(
      `SELECT game_id, name, tree_hash, created_at
       FROM drop_cas.tags
       WHERE game_id = $1
       ORDER BY created_at DESC`,
      gameId,
    ),
    listCasGameLaunches(gameId),
  ]);

  return {
    snapshots: snapshots.map((s) => ({
      treeHash: s.tree_hash,
      sourceName: s.source_name,
      totalSize: Number(s.total_size),
      fileCount: s.file_count,
      createdAt: new Date(s.created_at).toISOString(),
    })),
    tracks: tracks.map((t) => ({
      name: t.name,
      headTreeHash: t.head_tree_hash,
      updatedAt: new Date(t.updated_at).toISOString(),
    })),
    tags: tags.map((t) => ({
      name: t.name,
      treeHash: t.tree_hash,
      createdAt: new Date(t.created_at).toISOString(),
    })),
    launches,
  };
}

export async function recordStagedUpload(input: {
  uploadId: string;
  gameId: string;
  filename: string;
  stagedPath: string;
  sizeBytes: number;
  status?: "uploading" | "ready";
}): Promise<void> {
  await ensureCasSchema();
  const status = input.status ?? "ready";
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO drop_cas.staged_uploads (upload_id, game_id, filename, staged_path, size_bytes, status)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (upload_id) DO UPDATE SET
      size_bytes = EXCLUDED.size_bytes,
      status     = EXCLUDED.status
    `,
    input.uploadId,
    input.gameId,
    input.filename,
    input.stagedPath,
    input.sizeBytes,
    status,
  );
}

export async function getStagedUpload(
  uploadId: string,
  gameId: string,
): Promise<CasStagedUploadRow | null> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<CasStagedUploadRow[]>(
    `SELECT upload_id, game_id, filename, staged_path, size_bytes::text AS size_bytes, status, created_at
     FROM drop_cas.staged_uploads
     WHERE upload_id = $1 AND game_id = $2`,
    uploadId,
    gameId,
  );
  return rows[0] ?? null;
}

export async function deleteStagedUploadRow(uploadId: string): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `DELETE FROM drop_cas.staged_uploads WHERE upload_id = $1`,
    uploadId,
  );
}

export async function listStagedUploadsForGame(gameId: string): Promise<
  Array<{
    uploadId: string;
    filename: string;
    sizeBytes: number;
    status: string;
    createdAt: string;
  }>
> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<CasStagedUploadRow[]>(
    `SELECT upload_id, game_id, filename, staged_path, size_bytes::text AS size_bytes, status, created_at
     FROM drop_cas.staged_uploads
     WHERE game_id = $1
     ORDER BY created_at DESC`,
    gameId,
  );
  return rows.map((r) => ({
    uploadId: r.upload_id,
    filename: r.filename,
    sizeBytes: Number(r.size_bytes),
    status: r.status,
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

export interface CachedCasStats {
  snapshotCount: number;
  objectCount: number;
  storedBytes: number;
  logicalBytes: number;
  recipeCounts: { whole: number; chunked: number; delta: number };
}

export async function getCachedCasStats(
  gameId: string,
): Promise<CachedCasStats | null> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      snapshot_count: number;
      object_count: number;
      stored_bytes: string;
      logical_bytes: string;
      whole_recipes: number;
      chunked_recipes: number;
      delta_recipes: number;
    }>
  >(
    `SELECT snapshot_count, object_count, stored_bytes::text AS stored_bytes, logical_bytes::text AS logical_bytes,
            whole_recipes, chunked_recipes, delta_recipes
     FROM drop_cas.game_stats
     WHERE game_id = $1`,
    gameId,
  );
  const r = rows[0];
  if (!r) return null;
  return {
    snapshotCount: r.snapshot_count,
    objectCount: r.object_count,
    storedBytes: Number(r.stored_bytes),
    logicalBytes: Number(r.logical_bytes),
    recipeCounts: {
      whole: r.whole_recipes,
      chunked: r.chunked_recipes,
      delta: r.delta_recipes,
    },
  };
}

export async function upsertCachedCasStats(
  gameId: string,
  stats: CachedCasStats,
): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO drop_cas.game_stats
      (game_id, snapshot_count, object_count, stored_bytes, logical_bytes, whole_recipes, chunked_recipes, delta_recipes, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, now())
    ON CONFLICT (game_id) DO UPDATE SET
      snapshot_count  = EXCLUDED.snapshot_count,
      object_count    = EXCLUDED.object_count,
      stored_bytes    = EXCLUDED.stored_bytes,
      logical_bytes   = EXCLUDED.logical_bytes,
      whole_recipes   = EXCLUDED.whole_recipes,
      chunked_recipes = EXCLUDED.chunked_recipes,
      delta_recipes   = EXCLUDED.delta_recipes,
      updated_at      = now()
    `,
    gameId,
    stats.snapshotCount,
    stats.objectCount,
    stats.storedBytes,
    stats.logicalBytes,
    stats.recipeCounts.whole,
    stats.recipeCounts.chunked,
    stats.recipeCounts.delta,
  );
}

export async function listExpiredStagedUploads(
  ttlHours = 48,
): Promise<CasStagedUploadRow[]> {
  await ensureCasSchema();
  return prisma.$queryRawUnsafe<CasStagedUploadRow[]>(
    `SELECT upload_id, game_id, filename, staged_path, size_bytes::text AS size_bytes, status, created_at
     FROM drop_cas.staged_uploads
     WHERE created_at < now() - ($1 || ' hours')::interval`,
    String(ttlHours),
  );
}

/**
 * Return the subset of `gameIds` that have at least one CAS snapshot recorded.
 * Used by LibraryManager to avoid showing a false "No versions" warning for CAS games.
 */
export async function getCasGameIdsWithSnapshots(
  gameIds: string[],
): Promise<Set<string>> {
  if (gameIds.length === 0) return new Set();
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<{ game_id: string }[]>(
    `SELECT DISTINCT game_id
     FROM drop_cas.snapshots
     WHERE game_id = ANY($1::text[])`,
    gameIds,
  );
  return new Set(rows.map((r) => r.game_id));
}
