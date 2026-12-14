import assert from "node:assert/strict";
import {
  mkdtemp,
  mkdir,
  writeFile,
  readFile,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
const binary = process.argv[2] ?? "downpour";
const moduleUrl = process.argv[3]
  ? pathToFileURL(process.argv[3])
  : new URL(
      "../../server/server/internal/cas/writer-session.ts",
      import.meta.url,
    );
const { openCasWriterSession } = await import(moduleUrl.href);
const parent = await mkdtemp(path.join(tmpdir(), "drop-writer-smoke-"));
const store = path.join(parent, "store");
const source = path.join(parent, "source");
const other = path.join(parent, "other");
const sessions = [];
async function open(wait = false) {
  const session = await openCasWriterSession(binary, store, wait);
  sessions.push(session);
  return session;
}
function direct(...args) {
  return spawnSync(binary, ["cas", ...args, "--store", store], {
    encoding: "utf8",
    timeout: 15000,
  });
}
try {
  await mkdir(source);
  await mkdir(other);
  await writeFile(path.join(source, "game.bin"), "session fixture");
  const first = await open();
  await assert.rejects(open(), /operation is using this directory/);
  await assert.rejects(
    first.run(["list", "--store", other], undefined, () => {}),
    /reserved store/,
  );
  const lines = await first.run(
    ["ingest", source, "--store", store, "--tag", "fixture"],
    undefined,
    () => {},
  );
  assert.ok(lines.some((line) => line.includes("Ingested snapshot (tree):")));
  assert.notEqual(
    direct("track", "main", "fixture").status,
    0,
    "CLI acquired the lease before DB publication finished",
  );
  if (process.platform !== "win32") {
    const alias = path.join(parent, "alias");
    await symlink(store, alias);
    await assert.rejects(
      openCasWriterSession(binary, alias),
      /operation is using this directory/,
    );
  }
  const waiting = open(true);
  await first.close();
  const recovered = await waiting;
  assert.equal(recovered.child.exitCode, null);
  await recovered.close();
  assert.equal(direct("track", "main", "fixture").status, 0);
  const interrupted = await open();
  interrupted.child.kill("SIGKILL");
  await assert.rejects(interrupted.close());
  const restarted = await open();
  await restarted.close();
  const generation = JSON.parse(
    await readFile(path.join(store, ".storage-generation.json"), "utf8"),
  );
  assert.equal(generation.active, false);
  assert.deepEqual(
    JSON.parse(await readFile(path.join(store, "refs.json"), "utf8")).tags
      .fixture.length,
    64,
  );
  console.log(
    "Writer ownership smoke passed: canonical pool exclusion, publication lease, wait/restart recovery, cross-store rejection and standalone CLI interoperability.",
  );
} finally {
  await Promise.allSettled(sessions.map((session) => session.close()));
  await rm(parent, { recursive: true, force: true });
}
