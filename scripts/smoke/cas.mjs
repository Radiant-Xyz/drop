import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Runs against an installed binary, not a Cargo build tree. All writes are test-owned.
const binary = process.argv[2] ?? "downpour";
const root = mkdtempSync(path.join(tmpdir(), "drop-cas-smoke-"));
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `${command} failed:\n${result.stdout}\n${result.stderr}`,
  );
  return result.stdout;
}
function cas(...args) {
  return run(binary, ["cas", ...args]);
}
try {
  const help = run(binary, ["--help"]);
  for (const command of ["connect", "upload", "cas"])
    assert.ok(help.includes(command));
  const source = path.join(root, "source");
  const store = path.join(root, "store");
  const dest = path.join(root, "checkout");
  mkdirSync(path.join(source, "data"), { recursive: true });
  writeFileSync(path.join(source, "game.exe"), "first build\n");
  const shared = Buffer.alloc(2 * 1024 * 1024);
  for (let i = 0; i < shared.length; i++)
    shared[i] = (i * 31 + (i >>> 8)) % 251;
  writeFileSync(path.join(source, "data", "shared.bin"), shared);
  cas("ingest", source, "--store", store, "--track", "stable", "--tag", "v1");
  const first = JSON.parse(readFileSync(path.join(store, "refs.json"))).tags.v1;
  assert.match(first, /^[a-f0-9]{64}$/);

  // Exercise both the zip crate and libarchive, including a solid 7z archive.
  for (const [extension, args] of [
    ["zip", ["a", "-tzip"]],
    ["7z", ["a", "-t7z", "-ms=on"]],
  ]) {
    const archive = path.join(root, `game.${extension}`);
    run("7z", [...args, archive, "."], { cwd: source });
    cas("ingest", archive, "--store", store, "--tag", extension);
    assert.equal(
      JSON.parse(readFileSync(path.join(store, "refs.json"))).tags[extension],
      first,
    );
  }
  const tar = path.join(root, "game.tar.gz");
  run("tar", ["-czf", tar, "-C", source, "."]);
  cas("ingest", tar, "--store", store, "--tag", "tar");
  assert.equal(
    JSON.parse(readFileSync(path.join(store, "refs.json"))).tags.tar,
    first,
  );
  cas("checkout", "v1", dest, "--store", store);
  assert.deepEqual(readFileSync(path.join(dest, "data", "shared.bin")), shared);
  assert.equal(
    readFileSync(path.join(dest, "game.exe"), "utf8"),
    "first build\n",
  );

  writeFileSync(path.join(source, "game.exe"), "second build\n");
  cas("ingest", source, "--store", store, "--track", "stable", "--tag", "v2");
  cas("patch", "stable", dest, "--store", store);
  assert.equal(
    readFileSync(path.join(dest, "game.exe"), "utf8"),
    "second build\n",
  );
  assert.deepEqual(readFileSync(path.join(dest, "data", "shared.bin")), shared);
  cas("patch", "v1", dest, "--store", store);
  assert.equal(
    readFileSync(path.join(dest, "game.exe"), "utf8"),
    "first build\n",
  );
  cas("verify", "--deep", "--store", store);
  cas("gc", "--store", store);
  cas("verify", "--deep", "--store", store);
  cas("repack", "--dry-run", "--store", store);

  // A truncated upload must fail without publishing a snapshot.
  const bad = path.join(root, "truncated.zip");
  const zip = readFileSync(path.join(root, "game.zip"));
  writeFileSync(bad, zip.subarray(0, Math.floor(zip.length / 2)));
  const badStore = path.join(root, "bad-store");
  const result = spawnSync(
    binary,
    ["cas", "ingest", bad, "--store", badStore],
    { encoding: "utf8" },
  );
  assert.ok(
    result.status !== null && result.status !== 0,
    "truncated archive accepted",
  );
  assert.equal(readdirSync(path.join(badStore, "trees")).length, 0);
  console.log(
    "CAS smoke passed: installed CLI, ZIP/solid 7z/tar.gz, matching hashes, checkout, cross-patch, rollback, deep verification, GC, repack, truncated archive rejection.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
