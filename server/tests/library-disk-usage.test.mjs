import { test } from "node:test";
import assert from "node:assert/strict";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  measureLibraryDiskUsage,
  LibraryDiskScanQueue,
} from "../server/internal/cas/library-disk-usage.ts";
import { libraryDiskUsageResult } from "../utils/library-disk-usage.ts";

test("allocated storage counts metadata and hard links once, handles sparse files, and does not traverse symlinks", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "drop-library-size-"));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  const store = path.join(dir, "shared"),
    outside = path.join(dir, "outside");
  await fsp.mkdir(store);
  await fsp.mkdir(outside);
  await fsp.writeFile(path.join(store, "object"), Buffer.alloc(8192));
  await fsp.link(path.join(store, "object"), path.join(store, "hardlink"));
  const sparse = await fsp.open(path.join(store, "sparse"), "w");
  await sparse.truncate(128 * 1024 * 1024);
  await sparse.close();
  await fsp.writeFile(path.join(outside, "foreign"), Buffer.alloc(32768));
  await fsp.symlink(outside, path.join(store, "external"));
  const observed = [];
  const result = await measureLibraryDiskUsage(store, (n) => observed.push(n));
  assert.equal(result.files, 2);
  assert.equal(result.fileBytes, 8192 + 128 * 1024 * 1024);
  const expected = await Promise.all(
    [
      store,
      path.join(store, "object"),
      path.join(store, "sparse"),
      path.join(store, "external"),
    ].map((p) => fsp.lstat(p)),
  );
  assert.equal(
    result.allocatedBytes,
    expected.reduce((sum, st) => sum + st.blocks * 512, 0),
  );
  assert.ok(result.allocatedBytes < result.fileBytes);
  assert.deepEqual(observed, [1, 2]);
});
test("missing CAS roots are empty, other filesystem errors fail", async () => {
  assert.equal(
    (await measureLibraryDiskUsage("/nonexistent-drop-cas-size-fixture"))
      .allocatedBytes,
    0,
  );
  await assert.rejects(() => measureLibraryDiskUsage("\0"), /null bytes/);
});
test("the queue serializes scans and recovers after failure", async () => {
  const queue = new LibraryDiskScanQueue();
  const order = [];
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const first = queue.run(async () => {
    order.push("first");
    await gate;
    throw new Error("injected");
  });
  const second = queue.run(async () => {
    order.push("second");
    return 42;
  });
  await Promise.resolve();
  assert.deepEqual(order, ["first"]);
  release();
  await assert.rejects(first, /injected/);
  assert.equal(await second, 42);
  assert.deepEqual(order, ["first", "second"]);
});
test("storage results replay from task logs without trusting incomplete or malformed values", () => {
  const value = {
    allocatedBytes: 512,
    fileBytes: 10,
    files: 1,
    measuredAt: new Date().toISOString(),
  };
  assert.deepEqual(
    libraryDiskUsageResult([
      "noise",
      JSON.stringify({ libraryDiskUsage: value }),
    ]),
    value,
  );
  for (const bad of [
    { ...value, allocatedBytes: -1 },
    { ...value, files: 1.5 },
    { ...value, measuredAt: "bad" },
  ])
    assert.equal(
      libraryDiskUsageResult([JSON.stringify({ libraryDiskUsage: bad })]),
      undefined,
    );
});

test("only complete inactive CLI generations allow cache reuse", async () => {
  const { libraryStorageGenerationStable } =
    await import("../utils/library-disk-usage.ts");
  assert.equal(libraryStorageGenerationStable(null), true);
  assert.equal(
    libraryStorageGenerationStable(
      JSON.stringify({ version: 1, generation: "one", active: false }),
    ),
    true,
  );
  for (const raw of [
    "bad",
    "{}",
    JSON.stringify({ version: 2, generation: "one", active: false }),
    JSON.stringify({ version: 1, generation: "one", active: true }),
  ])
    assert.equal(libraryStorageGenerationStable(raw), false);
});
