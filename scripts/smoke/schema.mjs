import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { createRequire, registerHooks } from "node:module";
import { createCasSchemaInitializer } from "../../server/server/internal/cas/schema.ts";

const { Pool } = createRequire(
  new URL("../../server/package.json", import.meta.url),
)("pg");
const name = `drop-schema-smoke-${randomUUID()}`;
const password = randomBytes(24).toString("hex");
function docker(args) {
  const result = spawnSync("docker", args, {
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(
    result.status,
    0,
    (result.stderr ?? "").replaceAll(password, "[redacted]"),
  );
  return result.stdout.trim();
}
let pool;
try {
  docker([
    "run",
    "--detach",
    "--name",
    name,
    "--publish",
    "127.0.0.1::5432",
    "--env",
    `POSTGRES_PASSWORD=${password}`,
    "postgres:14-alpine",
  ]);
  const port = Number(docker(["port", name, "5432/tcp"]).split(":").at(-1));
  pool = new Pool({
    host: "127.0.0.1",
    port,
    user: "postgres",
    password,
    database: "postgres",
    max: 4,
  });
  const deadline = Date.now() + 30000;
  while (true) {
    try {
      await pool.query("SELECT 1");
      break;
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  const database = {
    $executeRawUnsafe: async (sql, ...args) =>
      (await pool.query(sql, args)).rowCount,
    $queryRawUnsafe: async (sql, ...args) => (await pool.query(sql, args)).rows,
    $transaction: async (run) => {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await run({
          $executeRawUnsafe: async (sql, ...args) =>
            (await client.query(sql, args)).rowCount,
          $queryRawUnsafe: async (sql, ...args) =>
            (await client.query(sql, args)).rows,
        });
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      } finally {
        client.release();
      }
    },
  };
  await pool.query(`CREATE TABLE "Library" (id TEXT PRIMARY KEY);
    INSERT INTO "Library" VALUES ('normal'),('cas'),('alias');
    CREATE TABLE "Game" (id TEXT PRIMARY KEY, "libraryId" TEXT REFERENCES "Library"(id) ON DELETE CASCADE);
    INSERT INTO "Game" VALUES ('fixture','cas'),('other','alias'),('legacy','normal');
    CREATE SCHEMA drop_cas;
    CREATE TABLE drop_cas.snapshots (
      tree_hash TEXT PRIMARY KEY, game_id TEXT NOT NULL, source_name TEXT,
      total_size BIGINT NOT NULL, file_count INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    );
    INSERT INTO drop_cas.snapshots (game_id,tree_hash,total_size,file_count)
      VALUES ('legacy','retained',2,1)`);
  // Independent processes have independent initializers; PostgreSQL owns serialization.
  await Promise.all([
    createCasSchemaInitializer(database)(),
    createCasSchemaInitializer(database)(),
  ]);
  assert.deepEqual(
    (
      await pool.query(
        "SELECT version FROM drop_cas.schema_migrations ORDER BY version",
      )
    ).rows,
    [{ version: 1 }, { version: 2 }, { version: 3 }],
  );
  await pool.query(
    "INSERT INTO drop_cas.snapshots (game_id,tree_hash,total_size,file_count) VALUES ('fixture','hash',1,1)",
  );
  await pool.query(
    "INSERT INTO drop_cas.snapshots (game_id,tree_hash,total_size,file_count) VALUES ('other','retained',2,1)",
  );
  await createCasSchemaInitializer(database)();
  // Load the real reference helpers with only their DB dependency replaced by
  // this isolated PostgreSQL adapter. SQL and transactions are not mocked.
  globalThis.casSchemaSmokeDatabase = database;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (
        specifier === "../db/database" &&
        context.parentURL?.endsWith("/cas/db.ts")
      )
        return {
          url: "data:text/javascript,export default globalThis.casSchemaSmokeDatabase",
          shortCircuit: true,
        };
      if (specifier.startsWith("~/"))
        return next(
          new URL(`../../server/${specifier.slice(2)}.ts`, import.meta.url)
            .href,
          context,
        );
      if (
        specifier.startsWith(".") &&
        !specifier.endsWith(".ts") &&
        context.parentURL?.endsWith("/cas/db.ts")
      )
        return next(
          new URL(`${specifier}.ts`, context.parentURL).href,
          context,
        );
      return next(specifier, context);
    },
  });
  let refs;
  try {
    refs = await import("../../server/server/internal/cas/db.ts");
  } finally {
    hooks.deregister();
    delete globalThis.casSchemaSmokeDatabase;
  }
  await Promise.all([
    refs.upsertCasTrack("fixture", "release", "hash"),
    refs.upsertCasTrack("fixture", "beta", "hash"),
  ]);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM drop_cas.tracks WHERE game_id='fixture' AND is_default",
      )
    ).rows[0].count,
    "1",
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM drop_cas.track_snapshots WHERE game_id='fixture'",
      )
    ).rows[0].count,
    "2",
  );
  await assert.rejects(
    refs.upsertCasTrack("fixture", "foreign", "retained"),
    /Snapshot not found in this game/,
  );
  await assert.rejects(
    refs.addSnapshotToCasTrack("fixture", "missing", "hash"),
    /Track not found/,
  );
  await assert.rejects(
    refs.upsertCasTag("fixture", "foreign", "retained"),
    /Snapshot not found in this game/,
  );
  await assert.rejects(
    refs.reorderCasTrackSnapshots("fixture", "release", ["hash", "hash"]),
    /exactly once/,
  );
  await Promise.all([
    refs.setDefaultCasTrack("fixture", "release"),
    refs.setDefaultCasTrack("fixture", "beta"),
  ]);
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM drop_cas.tracks WHERE game_id='fixture' AND is_default",
      )
    ).rows[0].count,
    "1",
  );
  await assert.rejects(
    refs.withCasGameTransaction("fixture", async (tx) => {
      await refs.upsertCasTag("fixture", "rollback", "hash", tx);
      throw new Error("injected publication failure");
    }),
    /injected publication failure/,
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM drop_cas.tags WHERE name='rollback'",
      )
    ).rows[0].count,
    "0",
  );
  await assert.rejects(
    pool.query(
      "UPDATE drop_cas.tracks SET is_default=TRUE WHERE game_id='fixture'",
    ),
    { code: "23505" },
  );
  console.log(
    "CAS reference smoke passed: concurrent defaults, atomic membership, game boundaries, ordering validation and rollback.",
  );
  assert.equal(
    (await pool.query("SELECT count(*) FROM drop_cas.snapshots")).rows[0].count,
    "3",
  );
  await pool.query(
    "INSERT INTO drop_cas.schema_migrations (version) VALUES (999)",
  );
  await assert.rejects(
    createCasSchemaInitializer(database)(),
    /newer than this server/,
  );
  assert.equal(
    (await pool.query("SELECT count(*) FROM drop_cas.snapshots")).rows[0].count,
    "3",
  );
  console.log(
    "CAS schema smoke passed: concurrent initialization, versioned reuse, retained rows, fail-closed future schema.",
  );
  await pool.query(`DELETE FROM drop_cas.schema_migrations WHERE version IN (2,999);
    DROP INDEX drop_cas.idx_drop_cas_one_default_track;
    UPDATE drop_cas.tracks SET is_default=TRUE WHERE game_id='fixture'`);
  await assert.rejects(createCasSchemaInitializer(database)(), {
    code: "23505",
  });
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM drop_cas.tracks WHERE game_id='fixture' AND is_default",
      )
    ).rows[0].count,
    "2",
  );
  assert.equal(
    (
      await pool.query(
        "SELECT count(*) FROM drop_cas.schema_migrations WHERE version=2",
      )
    ).rows[0].count,
    "0",
  );
  console.log(
    "Conflicting legacy defaults fail migration without changing administrator choices.",
  );
  await pool.query(`INSERT INTO drop_cas.staged_uploads (upload_id,game_id,filename,staged_path,size_bytes) VALUES ('upload','fixture','game.zip','fixture',0);
    INSERT INTO drop_cas.library_storage_stats (library_id,store_root,measurement) VALUES ('cas','pool','{}'),('alias','pool','{}')`);
  await assert.rejects(pool.query(`DELETE FROM "Library" WHERE id='cas'`), {
    code: "23503",
  });
  assert.equal((await pool.query("SELECT * FROM drop_cas.tracks")).rowCount, 2);
  await pool.query(
    `DELETE FROM drop_cas.staged_uploads WHERE upload_id='upload'; DELETE FROM "Library" WHERE id='cas'`,
  );
  for (const table of ["tracks", "track_snapshots", "snapshots"])
    assert.equal(
      (
        await pool.query(
          `SELECT * FROM drop_cas.${table} WHERE game_id='fixture'`,
        )
      ).rowCount,
      0,
    );
  assert.deepEqual(
    (
      await pool.query(
        "SELECT game_id FROM drop_cas.snapshots ORDER BY game_id",
      )
    ).rows,
    [{ game_id: "legacy" }, { game_id: "other" }],
  );
  assert.deepEqual(
    (await pool.query("SELECT library_id FROM drop_cas.library_storage_stats"))
      .rows,
    [{ library_id: "alias" }],
  );
  await assert.rejects(
    pool.query(
      "INSERT INTO drop_cas.snapshots (game_id,tree_hash,total_size,file_count) VALUES ('fixture','late',1,1)",
    ),
    { code: "23503" },
  );
  console.log(
    "Source detachment preserves other games, blocks staged transfers and rejects late writes.",
  );
} finally {
  await pool?.end();
  docker(["rm", "--force", name]);
}
