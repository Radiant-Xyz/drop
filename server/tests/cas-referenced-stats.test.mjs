import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { readReferencedCasStats } from "../server/internal/cas/referenced-stats.ts";
const h = (n) => n.toString(16).padStart(64, "0");
async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drop-reference-stats-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  async function write(kind, n, data) {
    const key = h(n);
    const target = path.join(
      dir,
      kind,
      key.slice(0, 2),
      ...(kind === "objects" ? [key.slice(2, 4)] : []),
      key + (kind === "objects" ? "" : ".json.zst"),
    );
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(
      target,
      kind === "objects"
        ? Buffer.alloc(data)
        : zlib.zstdCompressSync(Buffer.from(JSON.stringify(data))),
    );
  }
  const recipe = (n, data) =>
    write("recipes", n, { file_hash: h(n), recipe: data });
  const tree = (n, files) =>
    write("trees", n, { files: files.map((n) => ({ file_hash: h(n) })) });
  return { dir, write, recipe, tree };
}
test("shared game totals count only its snapshots, unique chunks and transitive delta bases", async (t) => {
  const { dir, write, recipe, tree } = await fixture(t);
  await write("objects", 1, 11);
  await write("objects", 2, 22);
  await write("objects", 3, 33);
  await write("objects", 4, 44);
  await recipe(10, { type: "whole", object: h(1) });
  await recipe(11, {
    type: "chunked",
    chunks: [{ object: h(1) }, { object: h(2) }, { object: h(1) }],
  });
  await recipe(12, {
    type: "delta",
    delta_object: h(3),
    base_file_hash: h(11),
  });
  await recipe(13, { type: "whole", object: h(4) });
  await tree(20, [10, 12]);
  await tree(21, [10]);
  await tree(22, [10, 13]);
  const events = [];
  const a = await readReferencedCasStats(
    dir,
    [
      { treeHash: h(20), totalSize: 100 },
      { treeHash: h(21), totalSize: 50 },
    ],
    (e) => events.push(e),
  );
  assert.deepEqual(a, {
    snapshotCount: 2,
    logicalBytes: 150,
    objectCount: 3,
    storedBytes: 66,
    recipeCounts: { whole: 1, chunked: 1, delta: 1 },
  });
  const b = await readReferencedCasStats(dir, [
    { treeHash: h(22), totalSize: 200 },
  ]);
  assert.equal(b.logicalBytes, 200);
  assert.equal(b.storedBytes, 55);
  assert.equal(b.objectCount, 2);
  assert.deepEqual(events.at(-1), {
    phase: "stats.objects",
    completed: 3,
    total: 3,
  });
  const empty = await readReferencedCasStats("does-not-exist", []);
  assert.equal(empty.storedBytes, 0);
  assert.equal(empty.snapshotCount, 0);
});
test("missing recipes/objects and malformed references fail rather than caching partial totals", async (t) => {
  const { dir, write, tree, recipe } = await fixture(t);
  await tree(20, [10]);
  await assert.rejects(
    readReferencedCasStats(dir, [{ treeHash: h(20), totalSize: 1 }]),
    /ENOENT/,
  );
  await recipe(10, { type: "whole", object: h(1) });
  await assert.rejects(
    readReferencedCasStats(dir, [{ treeHash: h(20), totalSize: 1 }]),
    /ENOENT/,
  );
  await recipe(10, { type: "whole", object: "../../outside" });
  await assert.rejects(
    readReferencedCasStats(dir, [{ treeHash: h(20), totalSize: 1 }]),
    /Invalid CAS/,
  );
  await write("recipes", 10, {
    file_hash: h(99),
    recipe: { type: "whole", object: h(1) },
  });
  await assert.rejects(
    readReferencedCasStats(dir, [{ treeHash: h(20), totalSize: 1 }]),
    /hash mismatch/,
  );
});
test("cyclic delta references terminate without counting objects twice", async (t) => {
  const { dir, write, tree, recipe } = await fixture(t);
  await tree(20, [10]);
  await write("objects", 1, 7);
  await recipe(10, {
    type: "delta",
    delta_object: h(1),
    base_file_hash: h(11),
  });
  await recipe(11, {
    type: "delta",
    delta_object: h(1),
    base_file_hash: h(10),
  });
  const stats = await readReferencedCasStats(dir, [
    { treeHash: h(20), totalSize: 20 },
  ]);
  assert.equal(stats.storedBytes, 7);
  assert.equal(stats.recipeCounts.delta, 2);
});
