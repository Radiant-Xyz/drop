import type { Prisma, PrismaClient } from "~/prisma/client/client";

/** CAS owns its schema migrations. Public CAS library/game rows must be
 * detached before running vanilla Drop; see the CAS rollback guide. */
export function createCasSchemaInitializer(
  prisma: Pick<PrismaClient, "$transaction">,
) {
  let initialization: Promise<void> | undefined;
  return () => (initialization ??= initializeCasSchema(prisma));
}

async function initializeCasSchema(
  prisma: Pick<PrismaClient, "$transaction">,
): Promise<void> {
  await prisma.$transaction(
    async (tx) => {
      // One transaction-scoped lock serializes independent server processes.
      await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1146241363, 1)`);
      await tx.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS drop_cas`);
      await tx.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS drop_cas.schema_migrations (
      version INTEGER PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
      const versions = await tx.$queryRawUnsafe<Array<{ version: number }>>(
        `SELECT version FROM drop_cas.schema_migrations ORDER BY version`,
      );
      if (versions.some(({ version }) => version > 4))
        throw new Error("CAS schema is newer than this server supports");
      if (!versions.some(({ version }) => version === 1)) {
        await migrateLegacyCasSchema(tx);
        await tx.$executeRawUnsafe(
          `INSERT INTO drop_cas.schema_migrations (version) VALUES (1)`,
        );
      }
      if (!versions.some(({ version }) => version === 2)) {
        // Existing duplicate defaults require an explicit administrator choice;
        // migration must not silently change which track clients follow.
        await tx.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS idx_drop_cas_one_default_track
          ON drop_cas.tracks (game_id) WHERE is_default`);
        await tx.$executeRawUnsafe(
          `INSERT INTO drop_cas.schema_migrations (version) VALUES (2)`,
        );
      }
      if (!versions.some(({ version }) => version === 3)) {
        // Enforce ownership for new writes even during a concurrent source
        // removal. Leave pre-existing orphan records intact for manual recovery.
        for (const table of [
          "snapshots",
          "tracks",
          "track_snapshots",
          "tags",
          "game_stats",
          "launch_profiles",
          "game_launches",
          "launch_profile_assignments",
        ]) {
          await tx.$executeRawUnsafe(`ALTER TABLE drop_cas.${table} ADD CONSTRAINT ${table}_game_fk
            FOREIGN KEY (game_id) REFERENCES public."Game"(id) ON DELETE CASCADE NOT VALID`);
        }
        await tx.$executeRawUnsafe(`ALTER TABLE drop_cas.staged_uploads ADD CONSTRAINT staged_uploads_game_fk
          FOREIGN KEY (game_id) REFERENCES public."Game"(id) ON DELETE RESTRICT NOT VALID`);
        await tx.$executeRawUnsafe(`ALTER TABLE drop_cas.library_storage_stats ADD CONSTRAINT storage_library_fk
          FOREIGN KEY (library_id) REFERENCES public."Library"(id) ON DELETE CASCADE NOT VALID`);
        await tx.$executeRawUnsafe(
          `INSERT INTO drop_cas.schema_migrations (version) VALUES (3)`,
        );
      }
      if (!versions.some(({ version }) => version === 4)) {
        // Outbox table intentionally omits a foreign key to public."Library" so
        // pending disk cleanups survive library row deletion and server restarts.
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS drop_cas.pending_library_deletions (
            id           TEXT PRIMARY KEY,
            library_id   TEXT NOT NULL,
            library_name TEXT NOT NULL,
            base_dir     TEXT NOT NULL,
            scope        TEXT NOT NULL,
            game_ids     JSONB NOT NULL DEFAULT '[]'::jsonb,
            created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
          )
        `);
        await tx.$executeRawUnsafe(
          `INSERT INTO drop_cas.schema_migrations (version) VALUES (4)`,
        );
      }
    },
    { timeout: 60000 },
  );
}

async function migrateLegacyCasSchema(
  tx: Prisma.TransactionClient,
): Promise<void> {
  await tx.$executeRawUnsafe(`CREATE SCHEMA IF NOT EXISTS drop_cas;`);

  await tx.$executeRawUnsafe(`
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
  await tx.$executeRawUnsafe(`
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

  await tx.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_drop_cas_snapshots_game_id
      ON drop_cas.snapshots (game_id, created_at DESC);
  `);

  await tx.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.tracks (
      game_id        TEXT NOT NULL,
      name           TEXT NOT NULL,
      head_tree_hash TEXT NOT NULL,
      is_default     BOOLEAN NOT NULL DEFAULT FALSE,
      updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, name)
    );
  `);

  await tx.$executeRawUnsafe(`
    ALTER TABLE drop_cas.tracks
      ADD COLUMN IF NOT EXISTS is_default BOOLEAN NOT NULL DEFAULT FALSE;
  `);

  await tx.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.track_snapshots (
      game_id    TEXT NOT NULL,
      track_name TEXT NOT NULL,
      tree_hash  TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      added_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, track_name, tree_hash)
    );
  `);

  await tx.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_drop_cas_track_snapshots_order
      ON drop_cas.track_snapshots (game_id, track_name, sort_order ASC, added_at DESC);
  `);

  // Seed existing track heads into track_snapshots idempotently.
  await tx.$executeRawUnsafe(`
    INSERT INTO drop_cas.track_snapshots (game_id, track_name, tree_hash, sort_order)
    SELECT game_id, name, head_tree_hash, 0
    FROM drop_cas.tracks
    ON CONFLICT (game_id, track_name, tree_hash) DO NOTHING;
  `);

  await tx.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS drop_cas.tags (
      game_id    TEXT NOT NULL,
      name       TEXT NOT NULL,
      tree_hash  TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (game_id, name)
    );
  `);

  await tx.$executeRawUnsafe(`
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

  await tx.$executeRawUnsafe(
    `ALTER TABLE drop_cas.staged_uploads ADD COLUMN IF NOT EXISTS parts JSONB, ADD COLUMN IF NOT EXISTS ingest_options JSONB;`,
  );

  await tx.$executeRawUnsafe(`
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

  await tx.$executeRawUnsafe(
    `ALTER TABLE drop_cas.game_stats ADD COLUMN IF NOT EXISTS stats_basis TEXT`,
  );
  await tx.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS drop_cas.store_revisions (
    store_path TEXT PRIMARY KEY, revision BIGINT NOT NULL DEFAULT 0
  )`);

  await tx.$executeRawUnsafe(`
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

  await tx.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_drop_cas_launch_profiles_game_id
      ON drop_cas.launch_profiles (game_id, sort_order ASC);
  `);

  await tx.$executeRawUnsafe(`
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

  await tx.$executeRawUnsafe(`
    ALTER TABLE drop_cas.game_launches
      ADD COLUMN IF NOT EXISTS profile_id TEXT;
  `);

  await tx.$executeRawUnsafe(`
    CREATE INDEX IF NOT EXISTS idx_drop_cas_game_launches_game_id
      ON drop_cas.game_launches (game_id, sort_order ASC);
  `);

  await tx.$executeRawUnsafe(`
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
    await tx.$executeRawUnsafe(`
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

  await tx.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS drop_cas.library_storage_stats (
    library_id TEXT PRIMARY KEY, store_root TEXT NOT NULL, basis TEXT, measurement JSONB NOT NULL
  )`);
}
