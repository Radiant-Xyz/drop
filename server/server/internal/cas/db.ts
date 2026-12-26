import { createCasSchemaInitializer } from "./schema";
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

export const ensureCasSchema = createCasSchemaInitializer(prisma);

/** Serialize reference publication for a game, including DB-only edits. */
export async function withCasGameTransaction<T>(
  gameId: string,
  run: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  await ensureCasSchema();
  return prisma.$transaction(
    async (tx) => {
      const games = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id FROM "Game" WHERE id=$1 FOR UPDATE`,
        gameId,
      );
      if (!games.length)
        throw createError({ statusCode: 404, message: "Game not found" });
      return run(tx);
    },
    { timeout: 30000 },
  );
}

export async function requireCasSnapshot(
  gameId: string,
  treeHash: string,
  client: Pick<Prisma.TransactionClient, "$queryRawUnsafe"> = prisma,
) {
  const rows = await client.$queryRawUnsafe<Array<{ tree_hash: string }>>(
    `SELECT tree_hash FROM drop_cas.snapshots WHERE game_id=$1 AND tree_hash=$2`,
    gameId,
    treeHash,
  );
  if (!rows.length)
    throw createError({
      statusCode: 404,
      message: "Snapshot not found in this game",
    });
}

export async function upsertCasSnapshot(
  input: {
    treeHash: string;
    gameId: string;
    sourceName: string | null;
    totalSize: number;
    fileCount: number;
  },
  tx?: Prisma.TransactionClient,
): Promise<void> {
  await ensureCasSchema();
  await (tx ?? prisma).$executeRawUnsafe(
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
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (!tx)
    return withCasGameTransaction(gameId, (tx) =>
      upsertCasTrack(gameId, name, headTreeHash, tx),
    );
  await requireCasSnapshot(gameId, headTreeHash, tx);
  const existingDefault = await tx.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM drop_cas.tracks WHERE game_id = $1 AND is_default = TRUE LIMIT 1`,
    gameId,
  );
  const shouldBeDefault = existingDefault.length === 0;
  await tx.$executeRawUnsafe(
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
  await addSnapshotToCasTrack(gameId, name, headTreeHash, tx);
}

/** Associate a snapshot with a track without changing its head (or prepend if new). */
export async function addSnapshotToCasTrack(
  gameId: string,
  trackName: string,
  treeHash: string,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (!tx)
    return withCasGameTransaction(gameId, (tx) =>
      addSnapshotToCasTrack(gameId, trackName, treeHash, tx),
    );
  await requireCasSnapshot(gameId, treeHash, tx);
  const track = await tx.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM drop_cas.tracks WHERE game_id=$1 AND name=$2`,
    gameId,
    trackName,
  );
  if (!track.length)
    throw createError({ statusCode: 404, message: "Track not found" });

  const existing = await tx.$queryRawUnsafe<Array<{ tree_hash: string }>>(
    `SELECT tree_hash FROM drop_cas.track_snapshots
     WHERE game_id = $1 AND track_name = $2 AND tree_hash = $3
     LIMIT 1`,
    gameId,
    trackName,
    treeHash,
  );
  if (existing.length > 0) return;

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
}

/** Remove a snapshot from a track's membership list (refuses if it is the current track head). */
export async function removeSnapshotFromCasTrack(
  gameId: string,
  trackName: string,
  treeHash: string,
  tx?: Prisma.TransactionClient,
): Promise<{ ok: true } | { ok: false; reason: "not_found" | "is_head" }> {
  if (!tx)
    return withCasGameTransaction(gameId, (tx) =>
      removeSnapshotFromCasTrack(gameId, trackName, treeHash, tx),
    );
  const track = await tx.$queryRawUnsafe<Array<{ head_tree_hash: string }>>(
    `SELECT head_tree_hash FROM drop_cas.tracks WHERE game_id = $1 AND name = $2 LIMIT 1`,
    gameId,
    trackName,
  );
  if (track.length === 0) return { ok: false, reason: "not_found" };
  if (track[0].head_tree_hash === treeHash) {
    return { ok: false, reason: "is_head" };
  }
  await tx.$executeRawUnsafe(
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
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (!tx)
    return withCasGameTransaction(gameId, (tx) =>
      reorderCasTrackSnapshots(gameId, trackName, orderedTreeHashes, tx),
    );
  const tracks = await tx.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM drop_cas.tracks WHERE game_id=$1 AND name=$2`,
    gameId,
    trackName,
  );
  if (!tracks.length)
    throw createError({ statusCode: 404, message: "Track not found" });
  const members = await tx.$queryRawUnsafe<Array<{ tree_hash: string }>>(
    `SELECT tree_hash FROM drop_cas.track_snapshots WHERE game_id=$1 AND track_name=$2`,
    gameId,
    trackName,
  );
  const selected = new Set(orderedTreeHashes);
  if (
    selected.size !== orderedTreeHashes.length ||
    selected.size !== members.length ||
    members.some(({ tree_hash }) => !selected.has(tree_hash))
  )
    throw createError({
      statusCode: 400,
      message: "Ordering must contain every track snapshot exactly once",
    });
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
}

export async function setDefaultCasTrack(
  gameId: string,
  name: string,
  tx?: Prisma.TransactionClient,
): Promise<boolean> {
  if (!tx)
    return withCasGameTransaction(gameId, (tx) =>
      setDefaultCasTrack(gameId, name, tx),
    );
  const found = await tx.$queryRawUnsafe<Array<{ name: string }>>(
    `SELECT name FROM drop_cas.tracks WHERE game_id = $1 AND name = $2 LIMIT 1`,
    gameId,
    name,
  );
  if (found.length === 0) return false;
  await tx.$executeRawUnsafe(
    `UPDATE drop_cas.tracks SET is_default = FALSE WHERE game_id = $1`,
    gameId,
  );
  await tx.$executeRawUnsafe(
    `UPDATE drop_cas.tracks SET is_default = TRUE, updated_at = now() WHERE game_id = $1 AND name = $2`,
    gameId,
    name,
  );
  return true;
}

export async function deleteCasTrack(
  gameId: string,
  name: string,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (!tx)
    return withCasGameTransaction(gameId, (tx) =>
      deleteCasTrack(gameId, name, tx),
    );
  const deleted = await tx.$queryRawUnsafe<Array<{ is_default: boolean }>>(
    `DELETE FROM drop_cas.tracks WHERE game_id = $1 AND name = $2 RETURNING is_default`,
    gameId,
    name,
  );
  await tx.$executeRawUnsafe(
    `DELETE FROM drop_cas.track_snapshots WHERE game_id = $1 AND track_name = $2`,
    gameId,
    name,
  );
  await tx.$executeRawUnsafe(
    `DELETE FROM drop_cas.launch_profile_assignments WHERE game_id = $1 AND ref_kind = 'track' AND ref_key = $2`,
    gameId,
    name,
  );
  if (deleted[0]?.is_default) {
    await tx.$executeRawUnsafe(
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
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (!tx)
    return withCasGameTransaction(gameId, (tx) =>
      upsertCasTag(gameId, name, treeHash, tx),
    );
  await requireCasSnapshot(gameId, treeHash, tx);
  await tx.$executeRawUnsafe(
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
  tx?: Prisma.TransactionClient,
): Promise<void> {
  if (!tx)
    return withCasGameTransaction(gameId, (tx) =>
      deleteCasTag(gameId, name, tx),
    );
  await tx.$executeRawUnsafe(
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

export async function listCasGameState(
  gameId: string,
  tx?: Prisma.TransactionClient,
): Promise<{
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
  if (!tx)
    return prisma.$transaction((tx) => listCasGameState(gameId, tx), {
      isolationLevel: "RepeatableRead",
    });

  const [snapshots, tracks, trackSnapshots, tags, launchCfg] =
    await Promise.all([
      tx.$queryRawUnsafe<CasSnapshotRow[]>(
        `SELECT tree_hash, game_id, source_name, total_size::text AS total_size, file_count, created_at
       FROM drop_cas.snapshots
       WHERE game_id = $1
       ORDER BY created_at DESC`,
        gameId,
      ),
      tx.$queryRawUnsafe<CasTrackRow[]>(
        `SELECT game_id, name, head_tree_hash, is_default, updated_at
       FROM drop_cas.tracks
       WHERE game_id = $1
       ORDER BY is_default DESC, name ASC`,
        gameId,
      ),
      tx.$queryRawUnsafe<CasTrackSnapshotRow[]>(
        `SELECT game_id, track_name, tree_hash, sort_order, added_at
       FROM drop_cas.track_snapshots
       WHERE game_id = $1
       ORDER BY sort_order ASC, added_at DESC`,
        gameId,
      ),
      tx.$queryRawUnsafe<CasTagRow[]>(
        `SELECT game_id, name, tree_hash, created_at
       FROM drop_cas.tags
       WHERE game_id = $1
       ORDER BY created_at DESC`,
        gameId,
      ),
      listCasLaunchConfig(gameId, tx),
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

type CachedCasStatsRow = {
  snapshot_count: number;
  object_count: number;
  stored_bytes: string;
  logical_bytes: string;
  whole_recipes: number;
  chunked_recipes: number;
  delta_recipes: number;
};

function mapCachedCasStatsRow(
  r: CachedCasStatsRow | undefined,
): CachedCasStats | null {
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

export async function getCachedCasStats(
  gameId: string,
  basis: string,
): Promise<CachedCasStats | null> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<CachedCasStatsRow[]>(
    `SELECT snapshot_count, object_count, stored_bytes::text AS stored_bytes, logical_bytes::text AS logical_bytes,
            whole_recipes, chunked_recipes, delta_recipes
     FROM drop_cas.game_stats
     WHERE game_id = $1 AND stats_basis = $2`,
    gameId,
    basis,
  );
  return mapCachedCasStatsRow(rows[0]);
}

export async function getLatestCachedCasStats(
  gameId: string,
): Promise<CachedCasStats | null> {
  await ensureCasSchema();
  const rows = await prisma.$queryRawUnsafe<CachedCasStatsRow[]>(
    `SELECT snapshot_count, object_count, stored_bytes::text AS stored_bytes, logical_bytes::text AS logical_bytes,
            whole_recipes, chunked_recipes, delta_recipes
     FROM drop_cas.game_stats
     WHERE game_id = $1
     LIMIT 1`,
    gameId,
  );
  return mapCachedCasStatsRow(rows[0]);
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

export interface PendingCasLibraryDeletionRow {
  id: string;
  library_id: string;
  library_name: string;
  base_dir: string;
  scope: "shared" | "per-game";
  game_ids: string[];
  created_at: Date;
}

export async function insertPendingCasLibraryDeletion(
  input: Omit<PendingCasLibraryDeletionRow, "created_at">,
  tx: Pick<Prisma.TransactionClient, "$executeRawUnsafe">,
): Promise<void> {
  await ensureCasSchema();
  await tx.$executeRawUnsafe(
    `INSERT INTO drop_cas.pending_library_deletions
       (id, library_id, library_name, base_dir, scope, game_ids)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    input.id,
    input.library_id,
    input.library_name,
    input.base_dir,
    input.scope,
    JSON.stringify(input.game_ids),
  );
}

export async function listPendingCasLibraryDeletions(
  client: Pick<Prisma.TransactionClient, "$queryRawUnsafe"> = prisma,
): Promise<PendingCasLibraryDeletionRow[]> {
  await ensureCasSchema();
  const rows = await client.$queryRawUnsafe<
    Array<{
      id: string;
      library_id: string;
      library_name: string;
      base_dir: string;
      scope: string;
      game_ids: unknown;
      created_at: Date;
    }>
  >(
    `SELECT id, library_id, library_name, base_dir, scope, game_ids, created_at
     FROM drop_cas.pending_library_deletions
     ORDER BY created_at ASC`,
  );
  return rows.map((row) => ({
    id: row.id,
    library_id: row.library_id,
    library_name: row.library_name,
    base_dir: row.base_dir,
    scope: row.scope === "shared" ? "shared" : "per-game",
    game_ids: Array.isArray(row.game_ids)
      ? row.game_ids.filter((id): id is string => typeof id === "string")
      : [],
    created_at: row.created_at,
  }));
}

export async function deletePendingCasLibraryDeletion(
  id: string,
): Promise<void> {
  await ensureCasSchema();
  await prisma.$executeRawUnsafe(
    `DELETE FROM drop_cas.pending_library_deletions WHERE id = $1`,
    id,
  );
}
