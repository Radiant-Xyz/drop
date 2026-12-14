import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
const config = JSON.parse(readFileSync(0, "utf8"));
const source = mkdtempSync(path.join(tmpdir(), "drop-snapshot-delete-"));
writeFileSync(
  path.join(source, "game.bin"),
  "identical isolated snapshot deletion fixture",
);
let hash;
for (const game of [config.game, config.otherGame]) {
  const output = execFileSync(
    "/usr/local/bin/downpour",
    [
      "cas",
      "ingest",
      source,
      "--store",
      `/data/upload-smoke-library/games/${game}`,
      "--tag",
      "delete-fixture",
    ],
    { encoding: "utf8" },
  );
  hash = output.match(/Ingested snapshot \(tree\):\s+([0-9a-f]{64})/)[1];
}
async function request(game, suffix = "", method = "GET") {
  const response = await fetch(
    `http://127.0.0.1:3000/api/v1/cas/admin/games/${game}${suffix}`,
    {
      method,
      headers: { Authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(15000),
    },
  );
  assert.equal(response.status, 200);
  return response.json();
}
await request(config.game);
await request(config.otherGame);
assert.equal(
  (await request(config.game, `/snapshots/${hash}`, "DELETE")).deleted,
  true,
);
for (let refresh = 0; refresh < 2; refresh++) {
  assert.equal(
    (await request(config.game)).snapshots.some((s) => s.treeHash === hash),
    false,
    "deleted isolated snapshot was re-imported",
  );
  assert.equal(
    (await request(config.otherGame)).snapshots.some(
      (s) => s.treeHash === hash,
    ),
    true,
    "other isolated store lost identical content",
  );
}
for (const [game, present] of [
  [config.game, false],
  [config.otherGame, true],
])
  assert.equal(
    existsSync(
      `/data/upload-smoke-library/games/${game}/trees/${hash.slice(0, 2)}/${hash}.json.zst`,
    ),
    present,
  );
console.log(
  "Snapshot deletion smoke passed: isolated pools delete independently and browser refresh cannot resurrect a removed snapshot.",
);
