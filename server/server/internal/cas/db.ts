import { createError } from "h3";
import type { Prisma } from "~/prisma/client/client";
import { withUploadLock } from "~/utils/upload-lock";
import path from "node:path";
import type {
  ArchiveIngestOptions,
  ArchiveUploadPart,
} from "~/utils/archive-parts";
import fsp from "node:fs/promises";
import prisma from "../db/database";

export interface CasSnapshotRow {
  tree_hash: string;
  game_id: string;
  source_name: string | null;
  total_size: string; // BIGINT serialized as string by pg driver
  file_count: number;
  created_at: Date;
}

export async function listCasSnapshotHashes(gameId: string): Promise<string[]> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<Array<{ tree_hash: string }>>(
    `SELECT tree_hash FROM drop_cas.snapshots WHERE game_id = $1 ORDER BY tree_hash`,
    gameId,
  );
  return rows.map((row) => row.tree_hash);
}

export interface CasTrackRow {
  game_id: string;
  name: string;
  head_tree_hash: string;
  is_default: boolean;
  updated_at: Date;
}

export interface CasTrackSnapshotRow {
  game_id: string;
  track_name: string;
  tree_hash: string;
  sort_order: number;
  added_at: Date;
}

export interface CasTagRow {
  game_id: string;
  name: string;
  tree_hash: string;
  created_at: Date;
}

export interface CasStagedUploadRow {
  options: ArchiveIngestOptions | null;
  parts: ArchiveUploadPart[] | null;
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
      tree_hash   TEXT NOT NULL,
      game_id     TEXT NOT NULL,
      source_name TEXT,
      total_size  BIGINT NOT NULL,
      file_count  INTEGER NOT NULL,
      created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, tree_hash)
    );
  `);

  // Idempotent migration: upgrade legacy single-column PRIMARY KEY (tree_hash)
  // to composite PRIMARY KEY (game_id, tree_hash) so multiple games can reference
  // identical snapshots safely.
  await prisma.$executeRawUnsafe(`
    DO $$
    DECLARE
      pk_name text;
      pk_cols int;
    BEGIN
      SELECT c.conname, array_length(c.conkey, 1)
        INTO pk_name, pk_cols
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE n.nspname = 'drop_cas'
        AND t.relname = 'snapshots'
        AND c.contype = 'p'
      LIMIT 1;

      IF pk_name IS NOT NULL AND pk_cols = 1 THEN
        EXECUTE format('ALTER TABLE drop_cas.snapshots DROP CONSTRAINT %I', pk_name);
        ALTER TABLE drop_cas.snapshots ADD PRIMARY KEY (game_id, tree_hash);
      END IF;
    END $$;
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
      is_default     BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, name)
    );
  `);

  await prisma.$executeRawUnsafe(`
    ALTER TABLE drop_cas.tracks
      ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.track_snapshots (
      game_id    TEXT NOT NULL,
      track_name TEXT NOT NULL,
      tree_hash  TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, track_name, tree_hash)
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_drop_cas_track_snapshots_order
      ON drop_cas.track_snapshots (game_id, track_name, sort_order ASC, added_at DESC);
  `);

  // Seed existing track heads into track_snapshots idempotently.
  await prisma.$executeRawUnsafe(`
    INSERT INTO drop_cas.track_snapshots (game_id, track_name, tree_hash, sort_order)
    SELECT game_id, name, head_tree_hash, 0
    FROM drop_cas.tracks
    ON CONFLICT (game_id, track_name, tree_hash) DO NOTHING;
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

  await prisma.$executeRawUnsafe(
    `ALTER TABLE drop_cas.staged_uploads ADD COLUMN IF NOT EXISTS parts JSONB, ADD COLUMN IF NOT EXISTS ingest_options JSONB;`,
  );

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

  await prisma.$executeRawUnsafe(
    `ALTER TABLE drop_cas.game_stats ADD COLUMN IF NOT EXISTS stats_basis TEXT`,
  );
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS drop_cas.store_revisions (
    store_path TEXT PRIMARY KEY, revision BIGINT NOT NULL DEFAULT 0
  )`);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.launch_profiles (
      profile_id TEXT NOT NULL,
      game_id    TEXT NOT NULL,
      name       TEXT NOT NULL,
      is_default BOOLEAN NOT NULL DEFAULT FALSE,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, profile_id)
    );
  `);

  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_drop_cas_launch_profiles_game_id
      ON drop_cas.launch_profiles (game_id, sort_order ASC);
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.game_launches (
      launch_id       TEXT NOT NULL,
      game_id         TEXT NOT NULL,
      profile_id      TEXT,
      name            TEXT NOT NULL,
      command         TEXT NOT NULL,
      platform        TEXT NOT NULL,
      umu_id_override TEXT,
      sort_order      INTEGER NOT NULL DEFAULT 0,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, launch_id)
    );
  `);

  await prisma.$executeRawUnsafe(`
    ALTER TABLE drop_cas.game_launches
      ADD COLUMN IF NOT EXISTS profile_id TEXT;
  `);

  await prisma.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_drop_cas_game_launches_game_id
      ON drop_cas.game_launches (game_id, sort_order ASC);
  `);

  await prisma.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.launch_profile_assignments (
      game_id    TEXT NOT NULL,
      ref_kind   TEXT NOT NULL,
      ref_key    TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      PRIMARY KEY (game_id, ref_kind, ref_key)
    );
  `);

  // Profile and launch identifiers belong to a game. In particular, legacy
  // clients send "default" for every game's initial profile. Preserve all IDs
  // and rows when upgrading the former globally unique primary keys.
  for (const [table, column] of [
    ["launch_profiles", "profile_id"],
    ["game_launches", "launch_id"],
  ] as const) {
    await prisma.$executeRawUnsafe(`
      DO $$
      DECLARE pk_name text; pk_cols int;
      BEGIN
        LOCK TABLE drop_cas.${table} IN ACCESS EXCLUSIVE MODE;
        SELECT c.conname, array_length(c.conkey, 1)
          INTO pk_name, pk_cols
          FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = 'drop_cas' AND t.relname = '${table}' AND c.contype = 'p';
        IF pk_name IS NOT NULL AND pk_cols = 1 THEN
          EXECUTE format('ALTER TABLE drop_cas.${table} DROP CONSTRAINT %I', pk_name);
          ALTER TABLE drop_cas.${table} ADD PRIMARY KEY (game_id, ${column});
        END IF;
      END $$;
    `);
  }

  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS drop_cas.library_storage_stats (
    library_id TEXT PRIMARY KEY, store_root TEXT NOT NULL, basis TEXT, measurement JSONB NOT NULL
  )`);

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
    ON CONFLICT (game_id, tree_hash) DO UPDATE SET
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
  const existingDefault = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM drop_cas.tracks WHERE game_id = $1 AND is_default = TRUE LIMIT 1`,
    gameId,
  );
  const shouldBeDefault = existingDefault.length === 0;
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO drop_cas.tracks (game_id, name, head_tree_hash, is_default, updated_at)
    VALUES ($1, $2, $3, $4, now())
    ON CONFLICT (game_id, name) DO UPDATE SET
      head_tree_hash = EXCLUDED.head_tree_hash,
      updated_at     = now()
    `,
    gameId,
    name,
    headTreeHash,
    shouldBeDefault,
  );

  // Ensure the head snapshot is a member of this track (prepended at top if newly added).
  await addSnapshotToCasTrack(gameId, name, headTreeHash);
}

/** Associate a snapshot with a track without changing its head (or prepend if new). */
export async function addSnapshotToCasTrack(
  gameId: string,
  trackName: string,
  treeHash: string,
): Promise<void> {
  await ensureCasSchema();
  const existing = await prisma.$queryRawUnsafe<Array<{ tree_hash: string }>>(
    `SELECT tree_hash FROM drop_cas.track_snapshots
     WHERE game_id = $1 AND track_name = $2 AND tree_hash = $3
     LIMIT 1`,
    gameId,
    trackName,
    treeHash,
  );
  if (existing.length > 0) return;

  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `UPDATE drop_cas.track_snapshots
       SET sort_order = sort_order + 1
       WHERE game_id = $1 AND track_name = $2`,
      gameId,
      trackName,
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO drop_cas.track_snapshots (game_id, track_name, tree_hash, sort_order, added_at)
       VALUES ($1, $2, $3, 0, now())
       ON CONFLICT (game_id, track_name, tree_hash) DO NOTHING`,
      gameId,
      trackName,
      treeHash,
    );
  });
}

/** Remove a snapshot from a track's membership list (refuses if it is the current track head). */
export async function removeSnapshotFromCasTrack(
  gameId: string,
  trackName: string,
  treeHash: string,
): Promise<{ ok: true } | { ok: false; reason: "not_found" | "is_head" }> {
  await ensureCasSchema();
  const track = await prisma.$queryRawUnsafe<Array<{ head_tree_hash: string }>>(
    `SELECT head_tree_hash FROM drop_cas.tracks WHERE game_id = $1 AND name = $2 LIMIT 1`,
    gameId,
    trackName,
  );
  if (track.length === 0) return { ok: false, reason: "not_found" };
  if (track[0].head_tree_hash === treeHash) {
    return { ok: false, reason: "is_head" };
  }
  await prisma.$executeRawUnsafe(
    `DELETE FROM drop_cas.track_snapshots
     WHERE game_id = $1 AND track_name = $2 AND tree_hash = $3`,
    gameId,
    trackName,
    treeHash,
  );
  return { ok: true };
}

/** Save explicit ordering of snapshots within a track. */
export async function reorderCasTrackSnapshots(
  gameId: string,
  trackName: string,
  orderedTreeHashes: string[],
): Promise<void> {
  await ensureCasSchema();
  await prisma.$transaction(async (tx) => {
    for (let idx = 0; idx < orderedTreeHashes.length; idx++) {
      await tx.$executeRawUnsafe(
        `UPDATE drop_cas.track_snapshots
         SET sort_order = $4
         WHERE game_id = $1 AND track_name = $2 AND tree_hash = $3`,
        gameId,
        trackName,
        orderedTreeHashes[idx],
        idx,
      );
    }
  });
}

export async function setDefaultCasTrack(
  gameId: string,
  name: string,
): Promise<boolean> {
  await ensureCasSchema();
  const found = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM drop_cas.tracks WHERE game_id = $1 AND name = $2 LIMIT 1`,
    gameId,
    name,
  );
  if (found.length === 0) return false;
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `UPDATE drop_cas.tracks SET is_default = FALSE WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `UPDATE drop_cas.tracks SET is_default = TRUE, updated_at = now() WHERE game_id = $1 AND name = $2`,
      gameId,
      name,
    );
  });
  return true;
}

export async function deleteCasTrack(
  gameId: string,
  name: string,
): Promise<void> {
  await ensureCasSchema();
  const deleted = await prisma.$queryRawUnsafe<Array<{ is_default: boolean }>>(
    `DELETE FROM drop_cas.tracks WHERE game_id = $1 AND name = $2 RETURNING is_default`,
    gameId,
    name,
  );
  await prisma.$executeRawUnsafe(
    `DELETE FROM drop_cas.track_snapshots WHERE game_id = $1 AND track_name = $2`,
    gameId,
    name,
  );
  await prisma.$executeRawUnsafe(
    `DELETE FROM drop_cas.launch_profile_assignments WHERE game_id = $1 AND ref_kind = 'track' AND ref_key = $2`,
    gameId,
    name,
  );
  if (deleted[0]?.is_default) {
    await prisma.$executeRawUnsafe(
      `
      UPDATE drop_cas.tracks
      SET is_default = TRUE
      WHERE game_id = $1
        AND name = (
          SELECT name FROM drop_cas.tracks
          WHERE game_id = $1
          ORDER BY name ASC
          LIMIT 1
        )
      `,
      gameId,
    );
  }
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

export interface CasLaunchProfileItem {
  profileId: string;
  name: string;
  isDefault: boolean;
  launches: CasGameLaunchItem[];
}

export interface CasLaunchAssignmentItem {
  refKind: "track" | "snapshot";
  refKey: string;
  profileId: string;
}

export async function listCasLaunchConfig(
  gameId: string,
  client: Pick<Prisma.TransactionClient, "$queryRawUnsafe"> = prisma,
): Promise<{
  profiles: CasLaunchProfileItem[];
  assignments: CasLaunchAssignmentItem[];
}> {
  await ensureCasSchema();
  const [profileRows, launchRows, assignmentRows] = await Promise.all([
    client.$queryRawUnsafe<
      Array<{
        profile_id: string;
        name: string;
        is_default: boolean;
      }>
    >(
      `SELECT profile_id, name, is_default
       FROM drop_cas.launch_profiles
       WHERE game_id = $1
       ORDER BY is_default DESC, sort_order ASC, created_at ASC`,
      gameId,
    ),
    client.$queryRawUnsafe<
      Array<{
        launch_id: string;
        profile_id: string | null;
        name: string;
        command: string;
        platform: string;
        umu_id_override: string | null;
      }>
    >(
      `SELECT launch_id, profile_id, name, command, platform, umu_id_override
       FROM drop_cas.game_launches
       WHERE game_id = $1
       ORDER BY sort_order ASC, created_at ASC`,
      gameId,
    ),
    client.$queryRawUnsafe<
      Array<{
        ref_kind: string;
        ref_key: string;
        profile_id: string;
      }>
    >(
      `SELECT ref_kind, ref_key, profile_id
       FROM drop_cas.launch_profile_assignments
       WHERE game_id = $1`,
      gameId,
    ),
  ]);

  const toLaunchItem = (r: (typeof launchRows)[number]): CasGameLaunchItem => ({
    launchId: r.launch_id,
    name: r.name,
    command: r.command,
    platform:
      r.platform === "Linux" || r.platform === "macOS" ? r.platform : "Windows",
    umuIdOverride: r.umu_id_override,
  });

  // Backward compatibility: if no profiles exist yet, synthesize a Default profile
  // carrying any pre-existing game_launches rows.
  if (profileRows.length === 0) {
    return {
      profiles: [
        {
          profileId: "default",
          name: "Default",
          isDefault: true,
          launches: launchRows.map(toLaunchItem),
        },
      ],
      assignments: [],
    };
  }

  const defaultProfileId =
    profileRows.find((p) => p.is_default)?.profile_id ??
    profileRows[0].profile_id;
  const launchesByProfile = new Map<string, CasGameLaunchItem[]>();
  for (const r of launchRows) {
    const pid = r.profile_id ?? defaultProfileId;
    const arr = launchesByProfile.get(pid) ?? [];
    arr.push(toLaunchItem(r));
    launchesByProfile.set(pid, arr);
  }

  const validProfileIds = new Set(profileRows.map((p) => p.profile_id));

  return {
    profiles: profileRows.map((p) => ({
      profileId: p.profile_id,
      name: p.name,
      isDefault: p.is_default,
      launches: launchesByProfile.get(p.profile_id) ?? [],
    })),
    assignments: assignmentRows
      .filter(
        (a) =>
          (a.ref_kind === "track" || a.ref_kind === "snapshot") &&
          validProfileIds.has(a.profile_id),
      )
      .map((a) => ({
        refKind: a.ref_kind as "track" | "snapshot",
        refKey: a.ref_key,
        profileId: a.profile_id,
      })),
  };
}

export async function replaceCasLaunchConfig(
  gameId: string,
  profiles: Array<{
    profileId: string;
    name: string;
    isDefault: boolean;
    launches: Array<{
      launchId: string;
      name: string;
      command: string;
      platform: "Windows" | "Linux" | "macOS";
      umuIdOverride?: string | null;
    }>;
  }>,
  assignments: CasLaunchAssignmentItem[],
): Promise<{
  profiles: CasLaunchProfileItem[];
  assignments: CasLaunchAssignmentItem[];
}> {
  const profileIds = new Set<string>();
  const launchIds = new Set<string>();
  for (const profile of profiles) {
    if (profileIds.has(profile.profileId))
      throw createError({
        statusCode: 400,
        statusMessage: "Duplicate launch profile ID",
      });
    profileIds.add(profile.profileId);
    for (const launch of profile.launches) {
      if (launchIds.has(launch.launchId))
        throw createError({
          statusCode: 400,
          statusMessage: "Duplicate launch entry ID",
        });
      launchIds.add(launch.launchId);
    }
  }
  if (assignments.some((a) => !profileIds.has(a.profileId)))
    throw createError({
      statusCode: 400,
      statusMessage: "Assignment references an unknown launch profile",
    });
  await ensureCasSchema();
  return prisma.$transaction(async (tx) => {
    // Serialize replacements for this game, including concurrent browser saves.
    const games = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT id FROM "Game" WHERE id = $1 FOR UPDATE`,
      gameId,
    );
    if (games.length === 0)
      throw createError({ statusCode: 404, statusMessage: "Game not found" });
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.launch_profile_assignments WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.game_launches WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.launch_profiles WHERE game_id = $1`,
      gameId,
    );

    const validProfileIds = new Set<string>();
    for (let i = 0; i < profiles.length; i++) {
      const p = profiles[i];
      validProfileIds.add(p.profileId);
      await tx.$executeRawUnsafe(
        `
      INSERT INTO drop_cas.launch_profiles
        (profile_id, game_id, name, is_default, sort_order)
      VALUES ($1, $2, $3, $4, $5)
      `,
        p.profileId,
        gameId,
        p.name,
        p.isDefault,
        i,
      );
      for (let j = 0; j < p.launches.length; j++) {
        const l = p.launches[j];
        await tx.$executeRawUnsafe(
          `
        INSERT INTO drop_cas.game_launches
          (launch_id, game_id, profile_id, name, command, platform, umu_id_override, sort_order)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        `,
          l.launchId,
          gameId,
          p.profileId,
          l.name,
          l.command,
          l.platform,
          l.umuIdOverride ?? null,
          j,
        );
      }
    }

    for (const a of assignments) {
      if (!validProfileIds.has(a.profileId)) continue;
      await tx.$executeRawUnsafe(
        `
      INSERT INTO drop_cas.launch_profile_assignments
        (game_id, ref_kind, ref_key, profile_id)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT (game_id, ref_kind, ref_key) DO UPDATE SET
        profile_id = EXCLUDED.profile_id
      `,
        gameId,
        a.refKind,
        a.refKey,
        a.profileId,
      );
    }

    return listCasLaunchConfig(gameId, tx);
  });
}

export async function listCasGameState(gameId: string): Promise<{
  snapshots: Array<{
    treeHash: string;
    sourceName: string | null;
    totalSize: number;
    fileCount: number;
    createdAt: string;
  }>;
  tracks: Array<{
    name: string;
    headTreeHash: string;
    isDefault: boolean;
    updatedAt: string;
    snapshots: Array<{
      treeHash: string;
      sortOrder: number;
      addedAt: string;
    }>;
  }>;
  tags: Array<{ name: string; treeHash: string; createdAt: string }>;
  launches: CasGameLaunchItem[];
  launchProfiles: CasLaunchProfileItem[];
  launchAssignments: CasLaunchAssignmentItem[];
}> {
  await ensureCasSchema();

  const [snapshots, tracks, trackSnapshots, tags, launchCfg] =
    await Promise.all([
      prisma.$queryRawUnsafe<CasSnapshotRow[]>(
        `SELECT tree_hash, game_id, source_name, total_size::text AS total_size, file_count, created_at
       FROM drop_cas.snapshots
       WHERE game_id = $1
       ORDER BY created_at DESC`,
        gameId,
      ),
      prisma.$queryRawUnsafe<CasTrackRow[]>(
        `SELECT game_id, name, head_tree_hash, is_default, updated_at
       FROM drop_cas.tracks
       WHERE game_id = $1
       ORDER BY is_default DESC, name ASC`,
        gameId,
      ),
      prisma.$queryRawUnsafe<CasTrackSnapshotRow[]>(
        `SELECT game_id, track_name, tree_hash, sort_order, added_at
       FROM drop_cas.track_snapshots
       WHERE game_id = $1
       ORDER BY sort_order ASC, added_at DESC`,
        gameId,
      ),
      prisma.$queryRawUnsafe<CasTagRow[]>(
        `SELECT game_id, name, tree_hash, created_at
       FROM drop_cas.tags
       WHERE game_id = $1
       ORDER BY created_at DESC`,
        gameId,
      ),
      listCasLaunchConfig(gameId),
    ]);

  const trackMembersByName = new Map<
    string,
    Array<{ treeHash: string; sortOrder: number; addedAt: string }>
  >();
  for (const ts of trackSnapshots) {
    const list = trackMembersByName.get(ts.track_name) ?? [];
    list.push({
      treeHash: ts.tree_hash,
      sortOrder: ts.sort_order,
      addedAt: new Date(ts.added_at).toISOString(),
    });
    trackMembersByName.set(ts.track_name, list);
  }

  const defaultProfile =
    launchCfg.profiles.find((p) => p.isDefault) ?? launchCfg.profiles[0];

  const hasExplicitDefaultTrack = tracks.some((t) => Boolean(t.is_default));

  return {
    snapshots: snapshots.map((s) => ({
      treeHash: s.tree_hash,
      sourceName: s.source_name,
      totalSize: Number(s.total_size),
      fileCount: s.file_count,
      createdAt: new Date(s.created_at).toISOString(),
    })),
    tracks: tracks.map((t, idx) => ({
      name: t.name,
      headTreeHash: t.head_tree_hash,
      isDefault: hasExplicitDefaultTrack ? Boolean(t.is_default) : idx === 0,
      updatedAt: new Date(t.updated_at).toISOString(),
      snapshots: trackMembersByName.get(t.name) ?? [
        {
          treeHash: t.head_tree_hash,
          sortOrder: 0,
          addedAt: new Date(t.updated_at).toISOString(),
        },
      ],
    })),
    tags: tags.map((t) => ({
      name: t.name,
      treeHash: t.tree_hash,
      createdAt: new Date(t.created_at).toISOString(),
    })),
    launches: defaultProfile?.launches ?? [],
    launchProfiles: launchCfg.profiles,
    launchAssignments: launchCfg.assignments,
  };
}

export async function recordStagedUpload(input: {
  uploadId: string;
  gameId: string;
  filename: string;
  stagedPath: string;
  sizeBytes: number;
  status?: "uploading" | "ready";
  options?: ArchiveIngestOptions;
  parts?: ArchiveUploadPart[] | null;
}): Promise<void> {
  await ensureCasSchema();
  const status = input.status ?? "ready";
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO drop_cas.staged_uploads AS staged (upload_id, game_id, filename, staged_path, size_bytes, status, parts, ingest_options)
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)
    ON CONFLICT (upload_id) DO UPDATE SET
      size_bytes = EXCLUDED.size_bytes,
      status     = EXCLUDED.status,
      parts      = EXCLUDED.parts,
      ingest_options = COALESCE(EXCLUDED.ingest_options, staged.ingest_options)
    `,
    input.uploadId,
    input.gameId,
    input.filename,
    input.stagedPath,
    input.sizeBytes,
    status,
    input.parts ? JSON.stringify(input.parts) : null,
    input.options ? JSON.stringify(input.options) : null,
  );
}

export async function getStagedUpload(
  uploadId: string,
  gameId: string,
): Promise<CasStagedUploadRow | null> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<CasStagedUploadRow[]>(
    `SELECT upload_id, game_id, filename, staged_path, size_bytes::text AS size_bytes, status, created_at, parts, ingest_options AS options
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

export async function setStagedUploadStatus(
  uploadId: string,
  status: "uploading" | "ready" | "ingesting",
): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `UPDATE drop_cas.staged_uploads SET status = $2 WHERE upload_id = $1`,
    uploadId,
    status,
  );
}

/**
 * Called ONCE on server startup (never inside `ensureCasSchema`) to recover
 * any staged uploads that were mid-ingest when the server stopped.
 */
export async function recoverInterruptedCasIngests(
  withLease: (gameId: string, recover: () => Promise<void>) => Promise<void>,
): Promise<void> {
  await ensureCasSchema();
  const games = await prisma.$queryRawUnsafe<Array<{ game_id: string }>>(
    `SELECT DISTINCT game_id FROM drop_cas.staged_uploads WHERE status = 'ingesting'`,
  );
  for (const { game_id } of games) {
    await withLease(game_id, async () => {
      await prisma.$executeRawUnsafe(
        `UPDATE drop_cas.staged_uploads SET status = 'ready' WHERE game_id = $1 AND status = 'ingesting'`,
        game_id,
      );
    });
  }
}

/** Delete all `drop_cas.*` rows belonging to a game (used when a game is deleted). */
export async function deleteAllCasDbRowsForGame(gameId: string): Promise<void> {
  await ensureCasSchema();
  await prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.launch_profile_assignments WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.game_launches WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.launch_profiles WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.track_snapshots WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.tracks WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.tags WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.snapshots WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.staged_uploads WHERE game_id = $1`,
      gameId,
    );
    await tx.$executeRawUnsafe(
      `DELETE FROM drop_cas.game_stats WHERE game_id = $1`,
      gameId,
    );
  });
}

export async function listStagedUploadsForGame(gameId: string): Promise<
  Array<{
    uploadId: string;
    filename: string;
    sizeBytes: number;
    status: string;
    createdAt: string;
    options: ArchiveIngestOptions | null;
    parts: ArchiveUploadPart[] | null;
  }>
> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<CasStagedUploadRow[]>(
    `SELECT upload_id, game_id, filename, staged_path, size_bytes::text AS size_bytes, status, created_at, parts, ingest_options AS options
     FROM drop_cas.staged_uploads
     WHERE game_id = $1
     ORDER BY created_at DESC`,
    gameId,
  );
  const result: Array<{
    uploadId: string;
    filename: string;
    sizeBytes: number;
    status: string;
    createdAt: string;
    options: ArchiveIngestOptions | null;
    parts: ArchiveUploadPart[] | null;
  }> = [];

  for (const snapshot of rows) {
    const entry = await withUploadLock(snapshot.upload_id, async () => {
      const r = await getStagedUpload(snapshot.upload_id, gameId);
      if (!r) return null;
      if (r.parts && r.status !== "ingesting") {
        let changed = false;
        for (const part of r.parts) {
          const disk = await fsp
            .stat(path.join(path.dirname(r.staged_path), part.filename))
            .catch(() => null);
          const size = disk?.size ?? 0;
          if (part.uploadedBytes !== size) {
            part.uploadedBytes = size;
            changed = true;
          }
          if (part.complete && size !== part.totalSize) {
            part.complete = false;
            changed = true;
          }
        }
        if (changed) {
          const size = r.parts.reduce(
            (sum, part) => sum + part.uploadedBytes,
            0,
          );
          await prisma.$executeRawUnsafe(
            `UPDATE drop_cas.staged_uploads SET parts=$2::jsonb,size_bytes=$3,status=$4 WHERE upload_id=$1`,
            r.upload_id,
            JSON.stringify(r.parts),
            size,
            r.parts.every((part) => part.complete) ? r.status : "uploading",
          );
          if (!r.parts.every((part) => part.complete)) r.status = "uploading";
          r.size_bytes = String(size);
        }
      }
      const dbSize = Number(r.size_bytes);
      const diskStat = r.parts
        ? null
        : await fsp.stat(r.staged_path).catch(() => null);
      const liveSize = diskStat ? diskStat.size : dbSize;
      if (diskStat && diskStat.size !== dbSize) {
        await prisma
          .$executeRawUnsafe(
            `UPDATE drop_cas.staged_uploads SET size_bytes = $2 WHERE upload_id = $1`,
            r.upload_id,
            diskStat.size,
          )
          .catch(() => {});
      }
      return {
        uploadId: r.upload_id,
        filename: r.filename,
        sizeBytes: liveSize,
        status: r.status,
        createdAt: new Date(r.created_at).toISOString(),
        parts: r.parts,
        options: r.options,
      };
    });
    if (entry) result.push(entry);
  }

  return result;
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
  basis: string,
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
     WHERE game_id = $1 AND stats_basis = $2`,
    gameId,
    basis,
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
  basis: string,
): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `
    INSERT INTO drop_cas.game_stats
      (game_id, snapshot_count, object_count, stored_bytes, logical_bytes, whole_recipes, chunked_recipes, delta_recipes, stats_basis, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
    ON CONFLICT (game_id) DO UPDATE SET
      snapshot_count  = EXCLUDED.snapshot_count,
      object_count    = EXCLUDED.object_count,
      stored_bytes    = EXCLUDED.stored_bytes,
      logical_bytes   = EXCLUDED.logical_bytes,
      whole_recipes   = EXCLUDED.whole_recipes,
      chunked_recipes = EXCLUDED.chunked_recipes,
      delta_recipes   = EXCLUDED.delta_recipes,
      stats_basis     = EXCLUDED.stats_basis,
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
    basis,
  );
}

export async function listExpiredStagedUploads(
  ttlHours = 48,
): Promise<CasStagedUploadRow[]> {
  await ensureCasSchema();
  return prisma.$queryRawUnsafe<CasStagedUploadRow[]>(
    `SELECT upload_id, game_id, filename, staged_path, size_bytes::text AS size_bytes, status, created_at, parts, ingest_options AS options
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

export async function saveStagedIngestOptions(
  uploadId: string,
  options: ArchiveIngestOptions,
): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `UPDATE drop_cas.staged_uploads SET ingest_options=$2::jsonb WHERE upload_id=$1`,
    uploadId,
    JSON.stringify(options),
  );
}

export async function casTrackExists(
  gameId: string,
  name: string,
): Promise<boolean> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM drop_cas.tracks WHERE game_id=$1 AND name=$2 LIMIT 1`,
    gameId,
    name,
  );
  return rows.length > 0;
}

/** Durable cache generation for all games using the same physical store. */
export async function casStoreRevision(
  storePath: string,
  advance = false,
): Promise<string> {
  await ensureCasSchema();
  if (advance) {
    const rows = await prisma.$queryRawUnsafe<Array<{ revision: string }>>(
      `INSERT INTO drop_cas.store_revisions (store_path, revision) VALUES ($1, 1)
       ON CONFLICT (store_path) DO UPDATE SET revision = drop_cas.store_revisions.revision + 1
       RETURNING revision::text AS revision`,
      storePath,
    );
    return rows[0]!.revision;
  }
  const rows = await prisma.$queryRawUnsafe<Array<{ revision: string }>>(
    `SELECT revision::text AS revision FROM drop_cas.store_revisions WHERE store_path = $1`,
    storePath,
  );
  return rows[0]?.revision ?? "0";
}
