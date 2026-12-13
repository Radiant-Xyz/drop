import {
  rarFixtureParts,
  encryptedArchiveFixtures,
} from "./archive-fixtures.mjs";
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
import { fileURLToPath } from "node:url";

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

  const scoped = run(
    binary,
    [
      "cas",
      "verify",
      "--store",
      store,
      "--snapshots-stdin",
      "--deep",
      "--progress-json",
    ],
    { input: JSON.stringify([first]) },
  );
  const scopedEvents = scoped
    .split("\n")
    .filter((line) => line.startsWith("CAS_PROGRESS "))
    .map((line) => JSON.parse(line.slice(13)));
  assert.ok(
    !scopedEvents.some((event) => event.phase.startsWith("verify.scan_")),
  );
  assert.ok(
    scopedEvents.some(
      (event) =>
        event.phase === "verify.objects" &&
        event.total > 0 &&
        event.completed === event.total,
    ),
  );
  assert.match(
    run(binary, ["cas", "verify", "--store", store, "--snapshots-stdin"], {
      input: "[]",
    }),
    /Verified 0 trees, 0 recipes, 0 objects/,
  );
  for (const input of ["not JSON", JSON.stringify(["../invalid"])]) {
    const invalid = spawnSync(
      binary,
      ["cas", "verify", "--store", store, "--snapshots-stdin"],
      { input, encoding: "utf8" },
    );
    assert.notEqual(invalid.status, 0);
  }

  assert.notEqual(
    spawnSync(
      binary,
      [
        "cas",
        "verify",
        "--store",
        store,
        "--snapshots-stdin",
        "--rebuild-refs",
      ],
      { input: "[]", encoding: "utf8" },
    ).status,
    0,
  );

  const scopedRepack = run(
    binary,
    [
      "cas",
      "repack",
      "--store",
      store,
      "--snapshots-stdin",
      "--no-gc",
      "--progress-json",
    ],
    { input: JSON.stringify([first]) },
  );
  const repackEvents = scopedRepack
    .split("\n")
    .filter((line) => line.startsWith("CAS_PROGRESS "))
    .map((line) => JSON.parse(line.slice(13)));
  assert.ok(!repackEvents.some((event) => event.phase.startsWith("gc.")));
  assert.notEqual(
    spawnSync(
      binary,
      ["cas", "repack", "--store", store, "--snapshots-stdin"],
      { input: "[]", encoding: "utf8" },
    ).status,
    0,
  );

  // Exercise the Rust ZIP and 7z readers, including a solid 7z archive.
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
  // Passwords reach the installed binary only through its private stdin pipe.
  for (const fixture of encryptedArchiveFixtures(
    process.argv[3] ??
      path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "../../libraries/droplet/src/cas/fixtures",
      ),
  )) {
    const directory = path.join(root, fixture.name);
    mkdirSync(directory);
    const files = fixture.files.map((part) => {
      const filename = path.join(directory, part.filename);
      writeFileSync(filename, part.data);
      return filename;
    });
    const args = [
      "cas",
      "ingest",
      files[0],
      ...files.slice(1).flatMap((file) => ["--volume", file]),
      "--store",
      path.join(directory, "cas"),
      "--password-stdin",
    ];
    const invalid = spawnSync(binary, args, {
      encoding: "utf8",
      input: JSON.stringify("wrong fixture key"),
    });
    assert.notEqual(invalid.status, 0, fixture.name);
    const refsPath = path.join(directory, "cas/refs.json");
    try {
      assert.equal(
        Object.keys(JSON.parse(readFileSync(refsPath)).snapshots).length,
        0,
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    run(binary, args, { input: JSON.stringify(fixture.key) });
    assert.equal(
      Object.values(JSON.parse(readFileSync(refsPath)).snapshots)[0].file_count,
      fixture.fileCount,
    );
    cas("verify", "--deep", "--store", path.join(directory, "cas"));
  }
  // Byte-split ZIP/7z must have the same tree as the unsplit source.
  for (const extension of ["zip", "7z"]) {
    const bytes = readFileSync(path.join(root, `game.${extension}`));
    const size = Math.ceil(bytes.length / 3);
    const parts = [];
    for (let offset = 0; offset < bytes.length; offset += size) {
      const filename = path.join(
        root,
        `split.${extension}.${String(parts.length + 1).padStart(3, "0")}`,
      );
      writeFileSync(filename, bytes.subarray(offset, offset + size));
      parts.push(filename);
    }
    cas(
      "ingest",
      parts[0],
      ...parts.slice(1).flatMap((part) => ["--volume", part]),
      "--store",
      store,
      "--tag",
      `split-${extension}`,
    );
    assert.equal(
      JSON.parse(readFileSync(path.join(store, "refs.json"))).tags[
        `split-${extension}`
      ],
      first,
    );
  }
  // Licensed real solid-RAR volumes exercise the installed decoder, not a mock.
  const fixtures =
    process.argv[3] ??
    fileURLToPath(
      new URL("../../libraries/droplet/src/cas/fixtures", import.meta.url),
    );
  const rar = rarFixtureParts(fixtures).map((part) => {
    const filename = path.join(root, part.filename);
    writeFileSync(filename, part.data);
    return filename;
  });
  const rarStore = path.join(root, "rar-store");
  cas(
    "ingest",
    rar[0],
    ...rar.slice(1).flatMap((part) => ["--volume", part]),
    "--store",
    rarStore,
    "--tag",
    "rar",
  );
  cas("verify", "--deep", "--store", rarStore);
  const rarCheckout = path.join(root, "rar-checkout");
  cas("checkout", "rar", rarCheckout, "--store", rarStore);
  assert.equal(readFileSync(path.join(rarCheckout, "cebula.txt")).length, 814);
  for (const parts of [rar.slice(0, -1), [rar[0], ...rar.slice(2)], [rar[0]]]) {
    const broken = path.join(root, `bad-rar-${parts.length}`);
    const result = spawnSync(
      binary,
      [
        "cas",
        "ingest",
        parts[0],
        ...parts.slice(1).flatMap((part) => ["--volume", part]),
        "--store",
        broken,
      ],
      { encoding: "utf8" },
    );
    assert.ok(
      result.status !== null && result.status !== 0,
      "incomplete RAR volume set accepted",
    );
    assert.equal(
      readdirSync(path.join(broken, "trees")).length,
      0,
      "incomplete RAR published a tree",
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
  const gcOutput = cas("gc", "--store", store, "--progress-json");
  const gcProgress = gcOutput
    .split("\n")
    .filter((line) => line.startsWith("CAS_PROGRESS "))
    .map((line) => JSON.parse(line.slice(13)));
  assert.ok(
    gcProgress.some(
      (event) => event.phase === "gc.scan_objects" && event.total === null,
    ),
  );
  assert.ok(
    gcProgress.some(
      (event) =>
        event.phase === "gc.sweep_objects" && event.completed === event.total,
    ),
  );
  assert.deepEqual(gcProgress.at(-1), {
    phase: "gc.complete",
    completed: 1,
    total: 1,
  });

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
    "CAS smoke passed: installed CLI, ZIP/solid 7z/tar.gz and multipart ZIP/7z/RAR, missing-volume rejection, matching hashes, checkout, cross-patch, rollback, deep verification, GC, repack, truncated archive rejection.",
  );
} finally {
  rmSync(root, { recursive: true, force: true });
}
