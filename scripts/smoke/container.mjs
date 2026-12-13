import { imageUploadFixture } from "./image-fixture.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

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
      call(["exec", db, "pg_isready", "-U", "drop", "-d", "drop"], false)
        .status === 0,
  );
  containers.push(app);
  // An optional candidate config enables config-only regression checks against an
  // already-built runtime. CI omits it and tests the config packaged in the image.
  const candidateProxy = process.env.SMOKE_PROXY_CONFIG;
  call([
    "run",
    ...(candidateProxy
      ? [
          "--mount",
          `type=bind,src=${resolve(candidateProxy)},dst=/nginx.conf,readonly`,
        ]
      : []),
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
  for (const name of ["web.mjs", "image-uploads.mjs"])
    call(["cp", script(name), `${app}:/tmp/drop-${name}`]);
  process.stdout.write(call(["exec", app, "node", "/tmp/drop-web.mjs"]).stdout);
  call([
    "exec",
    app,
    "node",
    "-e",
    "const assert=require('node:assert/strict'); (async()=>{const body=Buffer.alloc(64*1024*1024+1);for(const [path,size,status] of [...['game/image','game/image/','game/smoke/metadata','company/smoke/icon','company/smoke/banner','settings/logo','news'].flatMap(p=>[['/api/v1/admin/'+p,2*1024*1024,403],['/api/v1/admin/'+p,body.length,413]]),...['game/image-extra','game/smoke/metadata-extra','settings/logo-extra'].map(p=>['/api/v1/admin/'+p,2*1024*1024,413])]){const r=await fetch('http://127.0.0.1:3000'+path,{method:'POST',headers:{Connection:'close'},body:body.subarray(0,size),signal:AbortSignal.timeout(10000)});assert.equal(r.status,status,path);await r.arrayBuffer();}})().catch(e=>{console.error(e.message);process.exitCode=1;})",
  ]);
  console.log(
    "Image proxy smoke passed: exact media routes reach authorization above 1 MiB; oversized requests and lookalike routes remain blocked.",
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
      ["exec", "-i", app, "node", "/tmp/drop-image-uploads.mjs"],
      true,
      JSON.stringify(imageFixture),
    ).stdout,
  );

  call([
    "exec",
    app,
    "node",
    "-e",
    "fetch('http://127.0.0.1:5000/healthcheck',{signal:AbortSignal.timeout(3000)}).then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
  ]);
  const sql =
    "SELECT enumlabel::text FROM pg_enum JOIN pg_type ON enumtypid=pg_type.oid WHERE typname='LibraryBackend';";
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
  for (const value of ["Filesystem", "FlatFilesystem"])
    assert.ok(schema.includes(value), `missing schema value ${value}`);
  console.log(
    "Container smoke passed: fresh migrations, existing library types, nginx, Nuxt assets/styles, API authorization, and torrential.",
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
