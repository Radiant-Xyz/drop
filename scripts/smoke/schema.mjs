import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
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
  await pool.query(`CREATE SCHEMA drop_cas;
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
    (await pool.query("SELECT version FROM drop_cas.schema_migrations")).rows,
    [{ version: 1 }],
  );
  await pool.query(
    "INSERT INTO drop_cas.snapshots (game_id,tree_hash,total_size,file_count) VALUES ('fixture','hash',1,1)",
  );
  await pool.query(
    "INSERT INTO drop_cas.snapshots (game_id,tree_hash,total_size,file_count) VALUES ('other','retained',2,1)",
  );
  await createCasSchemaInitializer(database)();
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
} finally {
  await pool?.end();
  docker(["rm", "--force", name]);
}
