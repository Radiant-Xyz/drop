import { test } from "node:test";
import assert from "node:assert/strict";
import { collectCasResourceClosure } from "../server/internal/cas/resource-closure.ts";
const h = (n) => n.toString(16).padStart(64, "0");
test("shared-pool access follows only a game's snapshots and their transitive delta bases", async () => {
  const data = new Map([
    [h(1), { files: [{ file_hash: h(10) }] }],
    [h(2), { files: [{ file_hash: h(20) }] }],
    [
      h(10),
      {
        file_hash: h(10),
        recipe: { type: "delta", base_file_hash: h(11), delta_object: h(100) },
      },
    ],
    [
      h(11),
      {
        file_hash: h(11),
        recipe: {
          type: "chunked",
          chunks: [{ object: h(101) }, { object: h(102) }],
        },
      },
    ],
    [h(20), { file_hash: h(20), recipe: { type: "whole", object: h(200) } }],
  ]);
  const reads = [];
  const index = await collectCasResourceClosure([h(1)], async (kind, key) => {
    reads.push(key);
    return data.get(key);
  });
  assert.deepEqual([...index.trees], [h(1)]);
  assert.deepEqual([...index.recipes], [h(10), h(11)]);
  assert.deepEqual([...index.objects], [h(100), h(101), h(102)]);
  for (const hash of [h(2), h(20), h(200)]) {
    assert.equal(
      index.trees.has(hash) ||
        index.recipes.has(hash) ||
        index.objects.has(hash),
      false,
    );
    assert.equal(reads.includes(hash), false);
  }
});
test("malformed references, missing recipes and mismatched identities fail closed", async () => {
  for (const recipe of [
    undefined,
    { file_hash: h(99), recipe: { type: "whole", object: h(100) } },
    { file_hash: h(10), recipe: { type: "whole", object: "../outside" } },
  ])
    await assert.rejects(
      collectCasResourceClosure([h(1)], async (kind) =>
        kind === "trees" ? { files: [{ file_hash: h(10) }] } : recipe,
      ),
    );
});
test("delta cycles cannot loop or grant unrelated pool resources", async () => {
  const index = await collectCasResourceClosure([h(1)], async (kind, key) =>
    kind === "trees"
      ? { files: [{ file_hash: h(10) }] }
      : {
          file_hash: key,
          recipe: {
            type: "delta",
            delta_object: h(100),
            base_file_hash: key === h(10) ? h(11) : h(10),
          },
        },
  );
  assert.equal(index.recipes.size, 2);
  assert.equal(index.objects.size, 1);
});
