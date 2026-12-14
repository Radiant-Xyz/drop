import { test } from "node:test";
import assert from "node:assert/strict";
import { createCasSchemaInitializer } from "../server/internal/cas/schema.ts";

test("schema initialization shares one transaction and retains initialization failures", async () => {
  let attempts = 0;
  const failure = new Error("database unavailable");
  const initialize = createCasSchemaInitializer({
    $transaction: async () => {
      attempts++;
      throw failure;
    },
  });
  const first = initialize();
  assert.equal(first, initialize());
  await assert.rejects(first, failure);
  await assert.rejects(initialize(), failure);
  assert.equal(attempts, 1);
});

test("schema initialization rejects future schemas without running legacy DDL", async () => {
  const statements = [];
  const initialize = createCasSchemaInitializer({
    $transaction: async (run) =>
      run({
        $executeRawUnsafe: async (sql) => statements.push(sql),
        $queryRawUnsafe: async () => [{ version: 999 }],
      }),
  });
  await assert.rejects(initialize(), /newer than this server/);
  assert.ok(statements[0].includes("pg_advisory_xact_lock"));
  assert.equal(
    statements.some((sql) => sql.includes("drop_cas.snapshots")),
    false,
  );
});
