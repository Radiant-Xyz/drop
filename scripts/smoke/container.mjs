import { clientFixture } from "./client-fixture.mjs";
import { legacyLaunchFixture } from "./launch-fixture.mjs";
import { imageUploadFixture } from "./image-fixture.mjs";
import { uploadFixture } from "./upload-fixture.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const image = process.argv[2];
assert.ok(image, "Usage: node scripts/smoke/container.mjs <built-image>");
const engine = process.env.CONTAINER_ENGINE ?? "docker";
const prefix = JSON.parse(process.env.CONTAINER_ENGINE_ARGS ?? "[]");
assert.ok(Array.isArray(prefix) && prefix.every((x) => typeof x === "string"));
const id = `drop-smoke-${randomUUID()}`;
const db = `${id}-db`;
const app = `${id}-app`;
const password = randomBytes(24).toString("hex");
const postgres =
  process.env.SMOKE_POSTGRES_IMAGE ?? "docker.io/library/postgres:14-alpine";
const script = (name) => fileURLToPath(new URL(name, import.meta.url));
const containers = [];
let networkCreated = false;
const secrets = [password];
const redact = (text) =>
  secrets.reduce(
    (value, secret) => value.replaceAll(secret, "[redacted]"),
    text,
  );
function call(args, required = true, input) {
  const result = spawnSync(engine, [...prefix, ...args], {
    encoding: "utf8",
    input,
    timeout: 300_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (required) {
    if (result.error) throw new Error(redact(result.error.message));
    assert.equal(
      result.status,
      0,
      redact(
        `${engine} ${args[0]} failed:\n${result.stdout}\n${result.stderr}`,
      ),
    );
  }
  return result;
}
async function ready(description, probe) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    if (probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for ${description}`);
}
function clientAuthorityReady(container) {
  return (
    call(
      [
        "exec",
        container,
        "node",
        "-e",
        "fetch('http://127.0.0.1:3000/api/v1/client/user',{headers:{Authorization:'JWT smoke-unknown-client smoke-invalid-token'},signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.status===403?0:1)).catch(()=>process.exit(1))",
      ],
      false,
    ).status === 0
  );
}
try {
  call(["network", "create", id]);
  networkCreated = true;
  containers.push(db);
  call([
    "run",
    "--detach",
    "--name",
    db,
    "--network",
    id,
    "--env",
    "POSTGRES_USER=drop",
    "--env",
    "POSTGRES_DB=drop",
    "--env",
    `POSTGRES_PASSWORD=${password}`,
    postgres,
  ]);
  await ready(
    "Postgres",
    () =>
      call(
        [
          "exec",
          "--env",
          `PGPASSWORD=${password}`,
          db,
          "psql",
          "-h",
          "127.0.0.1",
          "-U",
          "drop",
          "-d",
          "drop",
          "-Atc",
          "SELECT 1",
        ],
        false,
      ).status === 0,
  );
  const { config: fixture, sql: seed } = uploadFixture();
  secrets.push(fixture.token, fixture.readToken, fixture.gameOnlyToken);
  call(
    [
      "exec",
      "-i",
      db,
      "psql",
      "-U",
      "drop",
      "-d",
      "drop",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    true,
    legacyLaunchFixture(fixture.game),
  );
  containers.push(app);
  call([
    "run",
    "--detach",
    "--name",
    app,
    "--network",
    id,
    "--env",
    `DATABASE_URL=postgresql://drop:${password}@${db}:5432/drop`,
    "--env",
    "EXTERNAL_URL=http://localhost:3000",
    "--env",
    "CHECK_FOR_UPDATES=false",
    image,
  ]);
  // Probe through nginx, not the internal Nuxt port. No host ports or real volumes are used.
  await ready(
    "Drop through nginx",
    () =>
      call(
        [
          "exec",
          app,
          "node",
          "-e",
          "fetch('http://127.0.0.1:3000/auth/signin',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
        ],
        false,
      ).status === 0,
  );
  await ready("client certificate authority", () => clientAuthorityReady(app));
  for (const name of [
    "web.mjs",
    "cas.mjs",
    "uploads.mjs",
    "shared-stats.mjs",
    "launch-config.mjs",
    "library-storage.mjs",
    "snapshot-deletion.mjs",
    "source-removal.mjs",
    "client-access.mjs",
    "writer-session.mjs",
    "generation-recovery.mjs",
  ])
    call(["cp", script(name), `${app}:/tmp/drop-${name}`]);
  call([
    "cp",
    script("../../libraries/droplet/src/cas/fixtures"),
    `${app}:/tmp/drop-cas-fixtures`,
  ]);
  call([
    "cp",
    script("archive-fixtures.mjs"),
    `${app}:/tmp/archive-fixtures.mjs`,
  ]);
  process.stdout.write(call(["exec", app, "node", "/tmp/drop-web.mjs"]).stdout);
  call([
    "exec",
    app,
    "node",
    "-e",
    "const assert=require('node:assert/strict'); (async()=>{const body=Buffer.alloc(64*1024*1024+1);for(const [path,size,status] of [['/api/v1/cas/admin/games/smoke/upload',body.length-1,403],['/api/v1/cas/admin/games/smoke/upload',body.length,413],['/api/v1/cas/admin/games/smoke/tracks',2*1024*1024,413]]){const r=await fetch('http://127.0.0.1:3000'+path,{method:'POST',body:body.subarray(0,size),signal:AbortSignal.timeout(10000)});assert.equal(r.status,status,path);await r.arrayBuffer();}})().catch(e=>{console.error(e.message);process.exitCode=1;})",
  ]);
  console.log(
    "Upload proxy smoke passed: 64 MiB chunks reach authorization, oversized chunks and large requests to other routes remain blocked.",
  );
  call([
    "exec",
    app,
    "node",
    "-e",
    "const fs=require('node:fs'); if(process.env.DROP_DOWNPOUR_BIN!=='/usr/local/bin/downpour'||!fs.existsSync(process.env.DROP_DOWNPOUR_BIN)||fs.existsSync('/app/torrential'))process.exit(1)",
  ]);
  process.stdout.write(
    call([
      "exec",
      app,
      "node",
      "/tmp/drop-cas.mjs",
      "/usr/local/bin/downpour",
      "/tmp/drop-cas-fixtures",
    ]).stdout,
  );
  for (const name of ["writer-session.ts", "process-lines.ts"])
    call([
      "cp",
      script("../../server/server/internal/cas/" + name),
      `${app}:/tmp/${name}`,
    ]);
  process.stdout.write(
    call([
      "exec",
      app,
      "node",
      "/tmp/drop-writer-session.mjs",
      "/usr/local/bin/downpour",
      "/tmp/writer-session.ts",
    ]).stdout,
  );

  // Authentication fixtures exist only in this throwaway database. No real user
  // account, password, cookie, or configured app data is read or changed.

  call(
    [
      "exec",
      "-i",
      db,
      "psql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "drop",
      "-d",
      "drop",
    ],
    true,
    seed,
  );
  const { config: imageFixture, sql: imageSeed } = imageUploadFixture();
  secrets.push(
    imageFixture.token,
    imageFixture.readToken,
    imageFixture.gameOnlyToken,
  );
  call(
    [
      "exec",
      "-i",
      db,
      "psql",
      "-U",
      "drop",
      "-d",
      "drop",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    true,
    imageSeed,
  );
  process.stdout.write(
    call(
      ["exec", "-i", app, "node", "/tmp/drop-launch-config.mjs"],
      true,
      JSON.stringify({ ...fixture, nonCasGame: imageFixture.game }),
    ).stdout,
  );
  const uploads = call(
    ["exec", "-i", app, "node", "/tmp/drop-uploads.mjs"],
    true,
    JSON.stringify(fixture),
  );
  process.stdout.write(uploads.stdout);
  const gcTaskId = uploads.stdout.match(
    /GC_PROGRESS_TASK=([0-9a-f-]{36})/,
  )?.[1];
  assert.ok(
    gcTaskId,
    "GC task was not created by the disposable upload fixture",
  );
  await ready("GC and statistics progress persisted", () => {
    const result = call([
      "exec",
      db,
      "psql",
      "-U",
      "drop",
      "-d",
      "drop",
      "-Atc",
      `SELECT row_to_json(t) FROM (SELECT success, progress, log FROM "Task" WHERE id = '${gcTaskId}') t;`,
    ]).stdout.trim();
    if (!result) return false;
    const task = JSON.parse(result);
    assert.equal(task.success, true);
    assert.equal(task.progress, 100);
    const updates = task.log
      .map((line) => JSON.parse(line).casProgress)
      .filter(Boolean);
    for (const phase of [
      "gc.scan_recipes",
      "gc.read_recipes",
      "gc.index_trees",
      "gc.mark_trees",
      "gc.scan_recipe_sweep",
      "gc.sweep_recipes",
      "gc.scan_objects",
      "gc.sweep_objects",
      "gc.clean_temporary",
      "gc.complete",
      "stats.refs",
      "stats.objects",
      "stats.recipes",
      "stats.save",
    ])
      assert.ok(
        updates.some((event) => event.phase === phase),
        `Missing measured phase ${phase}`,
      );
    const last = updates.at(-1);
    assert.deepEqual(
      { phase: last.phase, completed: last.completed, total: last.total },
      { phase: "stats.save", completed: 1, total: 1 },
    );
    assert.equal(last.stage, 13);
    assert.equal(last.stages, 13);
    assert.equal(last.overall, 100);
    assert.ok(
      updates.every(
        (event, index) =>
          index === 0 || event.overall >= updates[index - 1].overall,
      ),
      "Overall GC progress regressed",
    );
    return true;
  });
  for (const [endpoint, body, stages, finalPhase] of [
    ["verify", {}, 4, "verify.objects"],
    ["verify", { deep: true }, 5, "verify.deep_deltas"],
    ["repack", {}, 9, "stats.save"],
  ]) {
    const trigger = call(
      [
        "exec",
        "-i",
        app,
        "node",
        "-e",
        `const c=JSON.parse(require('node:fs').readFileSync(0,'utf8'));fetch('http://127.0.0.1:3000/api/v1/cas/admin/games/'+c.game+'/${endpoint}',{method:'POST',headers:{Authorization:'Bearer '+c.token,'Content-Type':'application/json'},body:JSON.stringify(${JSON.stringify(body)})}).then(async r=>{if(!r.ok)throw Error('Maintenance request failed: '+r.status);console.log((await r.json()).taskId)}).catch(e=>{console.error(e.message);process.exitCode=1})`,
      ],
      true,
      JSON.stringify(fixture),
    ).stdout.trim();
    assert.match(trigger, /^[0-9a-f-]{36}$/);
    await ready(endpoint + " overall progress", () => {
      const raw = call([
        "exec",
        db,
        "psql",
        "-U",
        "drop",
        "-d",
        "drop",
        "-Atc",
        `SELECT row_to_json(t) FROM (SELECT success,progress,log FROM "Task" WHERE id='${trigger}') t;`,
      ]).stdout.trim();
      if (!raw) return false;
      const task = JSON.parse(raw);
      assert.equal(task.success, true);
      assert.equal(task.progress, 100);
      const values = task.log
        .map((line) => JSON.parse(line).casProgress)
        .filter(Boolean);
      assert.equal(values.at(-1).stages, stages);
      assert.equal(values.at(-1).stage, stages);
      assert.equal(values.at(-1).phase, finalPhase);
      assert.equal(values.at(-1).overall, 100);
      assert.ok(
        values.every(
          (v, index) => !index || v.overall >= values[index - 1].overall,
        ),
        endpoint + " progress regressed",
      );
      return true;
    });
  }
  console.log(
    "Maintenance progress smoke passed: measured GC phases, statistics refresh, completion after cache persistence, and durable structured task logs.",
  );
  const shared = uploadFixture({ shared: true });
  secrets.push(
    shared.config.token,
    shared.config.readToken,
    shared.config.gameOnlyToken,
  );
  call(
    [
      "exec",
      "-i",
      db,
      "psql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "drop",
      "-d",
      "drop",
    ],
    true,
    shared.sql,
  );
  const sharedResult = call(
    ["exec", "-i", app, "node", "/tmp/drop-shared-stats.mjs"],
    true,
    JSON.stringify({ ...shared.config, isolatedLibrary: fixture.library }),
  );
  process.stdout.write(sharedResult.stdout);
  const sharedTask = sharedResult.stdout.match(
    /SHARED_GC_TASK=([0-9a-f-]{36})/,
  )?.[1];
  const expectedStored = Number(
    sharedResult.stdout.match(/SHARED_STORED_BYTES=(\d+)/)?.[1],
  );
  assert.ok(sharedTask);
  assert.ok(expectedStored > 0);
  await ready("shared store GC", () => {
    const raw = call([
      "exec",
      db,
      "psql",
      "-U",
      "drop",
      "-d",
      "drop",
      "-Atc",
      `SELECT row_to_json(t) FROM (SELECT success,actions,log FROM "Task" WHERE id='${sharedTask}') t`,
    ]).stdout.trim();
    if (!raw) return false;
    const task = JSON.parse(raw);
    assert.equal(task.success, true);
    assert.deepEqual(task.actions, [
      `Open Library:/admin/library/sources?manage=${shared.config.library}`,
    ]);
    const events = task.log
      .map((line) => JSON.parse(line).casProgress)
      .filter(Boolean);
    assert.equal(events.at(-1).stages, 10);
    assert.equal(events.at(-1).phase, "stats.invalidate");
    assert.equal(events.at(-1).overall, 100);
    return true;
  });
  // Old global cache entries must never be accepted under the new scoped semantics.
  call([
    "exec",
    db,
    "psql",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "drop",
    "-d",
    "drop",
    "-c",
    `UPDATE drop_cas.game_stats SET stats_basis=NULL,stored_bytes=999999,logical_bytes=999999 WHERE game_id='${shared.config.game}'`,
  ]);
  process.stdout.write(
    call(
      ["exec", "-i", app, "node", "/tmp/drop-shared-stats.mjs"],
      true,
      JSON.stringify({ ...shared.config, checkOnly: true, expectedStored }),
    ).stdout,
  );
  // Poison a current cache entry, then mutate the shared pool through the other game.
  call([
    "exec",
    db,
    "psql",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "drop",
    "-d",
    "drop",
    "-c",
    `UPDATE drop_cas.game_stats SET stored_bytes=999999 WHERE game_id='${shared.config.game}'`,
  ]);
  const mutate = call(
    [
      "exec",
      "-i",
      app,
      "node",
      "-e",
      `const c=JSON.parse(require('node:fs').readFileSync(0,'utf8'));fetch('http://127.0.0.1:3000/api/v1/cas/admin/libraries/'+c.library+'/repack',{method:'POST',headers:{Authorization:'Bearer '+c.token,'Content-Type':'application/json'},body:'{}'}).then(async r=>{if(!r.ok)throw Error(r.status);console.log((await r.json()).taskId)}).catch(e=>{console.error(e.message);process.exitCode=1})`,
    ],
    true,
    JSON.stringify(shared.config),
  ).stdout.trim();
  assert.match(mutate, /^[0-9a-f-]{36}$/);
  await ready("shared repack cache invalidation", () => {
    const raw = call([
      "exec",
      db,
      "psql",
      "-U",
      "drop",
      "-d",
      "drop",
      "-Atc",
      `SELECT row_to_json(t) FROM (SELECT success,actions,log FROM "Task" WHERE id='${mutate}') t`,
    ]).stdout.trim();
    if (!raw) return false;
    const task = JSON.parse(raw);
    assert.equal(task.success, true);
    assert.deepEqual(task.actions, [
      `Open Library:/admin/library/sources?manage=${shared.config.library}`,
    ]);
    const events = task.log
      .map((line) => JSON.parse(line).casProgress)
      .filter(Boolean);
    assert.ok(!events.some((event) => event.phase.startsWith("gc.")));
    assert.ok(
      task.log.some((line) =>
        /inspected 3 recipes/.test(JSON.parse(line).msg ?? ""),
      ),
      "library optimization must inspect recipes from both games",
    );
    assert.equal(events.at(-1).stages, 6);
    return true;
  });
  process.stdout.write(
    call(
      ["exec", "-i", app, "node", "/tmp/drop-shared-stats.mjs"],
      true,
      JSON.stringify({ ...shared.config, checkOnly: true, expectedStored }),
    ).stdout,
  );
  // Standalone maintenance must invalidate game caches without a web-side revision bump.
  call([
    "exec",
    db,
    "psql",
    "-v",
    "ON_ERROR_STOP=1",
    "-U",
    "drop",
    "-d",
    "drop",
    "-c",
    `UPDATE drop_cas.game_stats SET stored_bytes=999999 WHERE game_id='${shared.config.game}'`,
  ]);
  call([
    "exec",
    app,
    "/usr/local/bin/downpour",
    "cas",
    "repack",
    "--store",
    "/data/shared-stats-library/shared",
    "--no-gc",
  ]);
  process.stdout.write(
    call(
      ["exec", "-i", app, "node", "/tmp/drop-shared-stats.mjs"],
      true,
      JSON.stringify({ ...shared.config, checkOnly: true, expectedStored }),
    ).stdout,
  );
  process.stdout.write(
    call(
      ["exec", "-i", app, "node", "/tmp/drop-generation-recovery.mjs"],
      true,
      JSON.stringify({ ...shared.config, expectedStored }),
    ).stdout,
  );

  const allowed = clientFixture(false);
  const restricted = clientFixture(true);
  secrets.push(allowed.authorization, restricted.authorization);
  call(
    [
      "exec",
      "-i",
      db,
      "psql",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "drop",
      "-d",
      "drop",
    ],
    true,
    allowed.sql + restricted.sql,
  );
  process.stdout.write(
    call(
      ["exec", "-i", app, "node", "/tmp/drop-client-access.mjs"],
      true,
      JSON.stringify({
        game: shared.config.game,
        otherGame: shared.config.otherGame,
        allowed: allowed.authorization,
        restricted: restricted.authorization,
      }),
    ).stdout,
  );

  for (let verifyCase = 0; verifyCase < 3; verifyCase++) {
    const scopedResult = call(
      ["exec", "-i", app, "node", "/tmp/drop-shared-stats.mjs"],
      true,
      JSON.stringify({ ...shared.config, verifyScope: true, verifyCase }),
    ).stdout;
    const expected = JSON.parse(
      scopedResult.match(/SCOPED_VERIFY_TASK=(.*)/)?.[1] ?? "null",
    );
    assert.ok(expected);
    assert.match(expected.id, /^[0-9a-f-]{36}$/);
    await ready("snapshot-scoped verification", () => {
      const raw = call([
        "exec",
        db,
        "psql",
        "-U",
        "drop",
        "-d",
        "drop",
        "-Atc",
        `SELECT row_to_json(t) FROM (SELECT success,log FROM "Task" WHERE id='${expected.id}') t`,
      ]).stdout.trim();
      if (!raw) return false;
      const task = JSON.parse(raw);
      assert.equal(task.success, expected.success);
      const events = task.log
        .map((line) => JSON.parse(line).casProgress)
        .filter(Boolean);
      assert.ok(
        !events.some((event) => event.phase.startsWith("verify.scan_")),
      );
      const checked = events
        .filter((event) => event.phase === "verify.objects")
        .at(-1);
      assert.equal(checked.total, 2);
      assert.equal(checked.completed, 2);
      return true;
    });
  }
  console.log(
    "Scoped verification smoke passed: other-game corruption is excluded, required shared objects are verified, and object totals are exact.",
  );
  call([
    "exec",
    app,
    "node",
    "-e",
    "fetch('http://127.0.0.1:5000/healthcheck',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
  ]);
  const sql =
    "SELECT enumlabel::text FROM pg_enum JOIN pg_type ON enumtypid=pg_type.oid WHERE typname='LibraryBackend' UNION ALL SELECT to_regclass('drop_cas.track_snapshots')::text;";
  const schema = call([
    "exec",
    db,
    "psql",
    "-U",
    "drop",
    "-d",
    "drop",
    "-Atc",
    sql,
  ]).stdout;
  for (const value of [
    "Filesystem",
    "FlatFilesystem",
    "ContentAddressableStorage",
    "SharedContentAddressableStorage",
    "drop_cas.track_snapshots",
  ])
    assert.ok(schema.includes(value), `missing schema value ${value}`);
  console.log(
    "Container smoke passed: fresh migrations, existing/CAS library types, nginx, Nuxt assets/styles, API authorization, torrential, installed downpour CAS round trip.",
  );
  const storageConfig = {
    isolated: fixture,
    shared: shared.config,
    nonCasLibrary: undefined,
  };
  // The image fixture is a normal Filesystem library, not a CAS backend.
  storageConfig.nonCasLibrary = call([
    "exec",
    db,
    "psql",
    "-U",
    "drop",
    "-d",
    "drop",
    "-Atc",
    `SELECT "libraryId" FROM "Game" WHERE id='${imageFixture.game}'`,
  ]).stdout.trim();
  const storageRun = (mode, extra = {}) =>
    JSON.parse(
      call(
        ["exec", "-i", app, "node", "/tmp/drop-library-storage.mjs"],
        true,
        JSON.stringify({ ...storageConfig, mode, ...extra }),
      ).stdout,
    );
  const storageDone = async (ids) => {
    for (const taskId of ids) {
      assert.match(taskId, /^[a-f0-9-]{36}$/);
      await ready("library allocated storage measurement", () => {
        const raw = call([
          "exec",
          db,
          "psql",
          "-U",
          "drop",
          "-d",
          "drop",
          "-Atc",
          `SELECT row_to_json(t) FROM (SELECT success,progress,actions,log FROM "Task" WHERE id='${taskId}') t`,
        ]).stdout.trim();
        if (!raw) return false;
        const task = JSON.parse(raw);
        assert.equal(task.success, true);
        assert.equal(task.progress, 100);
        assert.deepEqual(task.actions, ["Open Library:/admin/library/sources"]);
        assert.ok(task.log.some((line) => JSON.parse(line).libraryDiskUsage));
        return true;
      });
    }
  };
  await storageDone(storageRun("start").tasks);
  const storageCache = storageRun("cached");
  await storageDone(
    storageRun("invalidate", { previous: storageCache.usages }).tasks,
  );
  storageRun("cached");
  await storageDone(storageRun("force").tasks);
  storageRun("cached");
  console.log(
    "Library storage smoke passed: both CAS backends match du allocated bytes, metadata included, read ACLs enforced, durable cache reused, standalone CLI changes invalidate, forced requests stay asynchronous, tasks link only to library sources.",
  );
  process.stdout.write(
    call(
      ["exec", "-i", app, "node", "/tmp/drop-snapshot-deletion.mjs"],
      true,
      JSON.stringify(fixture),
    ).stdout,
  );

  process.stdout.write(
    call(
      ["exec", "-i", app, "node", "/tmp/drop-source-removal.mjs"],
      true,
      JSON.stringify(shared.config),
    ).stdout,
  );

  // Reproduce running from a checkout with a sibling source directory, but no Cargo.
  const override = `${id}-executable-override`;
  containers.push(override);
  call([
    "run",
    "--detach",
    "--name",
    override,
    "--network",
    id,
    "--env",
    `DATABASE_URL=postgresql://drop:${password}@${db}:5432/drop`,
    "--env",
    "TORRENTIAL_PATH=/usr/bin/torrential",
    "--env",
    "CHECK_FOR_UPDATES=false",
    "--entrypoint",
    "sh",
    image,
    "-c",
    "mkdir -p /torrential && exec sh /app/startup/launch.sh",
  ]);
  await ready("explicit helper executable with sibling sources", () =>
    clientAuthorityReady(override),
  );
  console.log(
    "Helper launch smoke passed: TORRENTIAL_PATH overrides sibling source detection without requiring Cargo.",
  );
  const invalid = `${id}-invalid-db`;
  containers.push(invalid);
  const failedStartup = call(
    [
      "run",
      "--rm",
      "--name",
      invalid,
      "--network",
      "none",
      "--env",
      `DATABASE_URL=postgresql://drop:${password}@127.0.0.1:1/drop`,
      image,
    ],
    false,
  );
  assert.ok(
    failedStartup.status !== null && failedStartup.status !== 0,
    "entrypoint did not fail when database migrations failed",
  );
  assert.ok(
    !failedStartup.stdout?.includes("Listening on"),
    "application started after failed migrations",
  );
  console.log(
    "Entrypoint smoke passed: failed database migrations prevent application startup.",
  );
} catch (error) {
  const logs = call(["logs", app], false);
  process.stderr.write(
    redact((logs.stdout ?? "") + (logs.stderr ?? "")).replace(
      /([?&]token=)[^\s]+/g,
      "$1[redacted]",
    ),
  );
  throw error;
} finally {
  // These names and their anonymous volumes belong exclusively to this test run.
  for (const name of containers.reverse())
    call(["rm", "--force", "--volumes", name], false);
  if (networkCreated) call(["network", "rm", id], false);
}
