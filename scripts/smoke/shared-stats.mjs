import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
const config = JSON.parse(readFileSync(0, "utf8"));
const root = "/data/shared-stats-library/shared";
const route = (game, suffix = "") => `/api/v1/cas/admin/games/${game}${suffix}`;
async function request(game, suffix = "", body) {
  const response = await fetch("http://127.0.0.1:3000" + route(game, suffix), {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, 200, route(game, suffix));
  return response.json();
}
async function libraryCleanup(
  token = config.token,
  expected = 200,
  id = config.library,
) {
  const response = await fetch(
    `http://127.0.0.1:3000/api/v1/cas/admin/libraries/${id}/gc`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15000),
    },
  );
  assert.equal(response.status, expected);
  return response.json();
}
function read(kind, hash) {
  return JSON.parse(
    zlib
      .zstdDecompressSync(
        readFileSync(
          path.join(root, kind, hash.slice(0, 2), hash + ".json.zst"),
        ),
      )
      .toString(),
  );
}
async function waitForTask(taskId) {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const response = await fetch("http://127.0.0.1:3000/api/v1/admin/task", {
      headers: { Authorization: `Bearer ${config.token}` },
      signal: AbortSignal.timeout(15000),
    });
    assert.equal(response.status, 200);
    const tasks = await response.json();
    const task = tasks.historicalTasks.find((task) => task.id === taskId);
    if (task && !tasks.runningTasks.includes(taskId)) {
      assert.equal(task.success, true, JSON.stringify(task.error));
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Shared fixture task did not finish");
}
async function ingest(game, extra) {
  const sourcePath = `/data/shared-stats-source-${game}`;
  mkdirSync(sourcePath, { recursive: true });
  writeFileSync(path.join(sourcePath, "common.bin"), Buffer.alloc(500, 3));
  writeFileSync(
    path.join(sourcePath, "unique.bin"),
    Buffer.alloc(extra, extra),
  );
  const { taskId } = await request(game, "/ingest", { sourcePath });
  await waitForTask(taskId);
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const state = await request(game);
    if (state.snapshots.length === 1 && state.stats.snapshotCount === 1)
      return state;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error("Shared fixture ingest did not complete");
}
if (config.verifyScope) {
  const a = await request(config.game);
  const b = await request(config.otherGame);
  const objects = (state) =>
    new Set(
      state.snapshots.flatMap((snapshot) =>
        read("trees", snapshot.treeHash).files.map(
          (file) => read("recipes", file.file_hash).recipe.object,
        ),
      ),
    );
  const aObjects = objects(a);
  const otherOnly = [...objects(b)].find((hash) => !aObjects.has(hash));
  assert.ok(otherOnly);
  if (config.verifyCase === 0)
    writeFileSync(
      path.join(
        root,
        "objects",
        otherOnly.slice(0, 2),
        otherOnly.slice(2, 4),
        otherOnly,
      ),
      "corrupt unrelated game's object",
    );
  const [game, deep, success] = [
    [config.game, false, true],
    [config.game, true, true],
    [config.otherGame, false, false],
  ][config.verifyCase];
  const result = await request(game, "/verify", { deep });
  console.log(
    "SCOPED_VERIFY_TASK=" +
      JSON.stringify({ id: result.taskId, success, deep }),
  );
} else if (config.checkOnly) {
  const state = await request(config.game);
  assert.equal(state.stats.logicalBytes, 511);
  assert.equal(state.stats.storedBytes, config.expectedStored);
  console.log("Shared statistics cache invalidation passed.");
} else {
  const a = await ingest(config.game, 11);
  // Exercise last-owner snapshot deletion under the same reservation used by the CLI.
  const sourcePath = `/data/shared-stats-source-${config.game}`;
  writeFileSync(path.join(sourcePath, "unique.bin"), Buffer.alloc(19, 19));
  const { taskId } = await request(config.game, "/ingest", { sourcePath });
  await waitForTask(taskId);
  let added;
  const deleteDeadline = Date.now() + 30000;
  while (Date.now() < deleteDeadline) {
    const current = await request(config.game);
    if (current.snapshots.length === 2 && current.stats.snapshotCount === 2) {
      added = current.snapshots.find(
        (snapshot) => snapshot.treeHash !== a.snapshots[0].treeHash,
      );
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(added, "second snapshot was not published");
  const deleted = await fetch(
    `http://127.0.0.1:3000${route(config.game, "/snapshots/" + added.treeHash)}`,
    { method: "DELETE", headers: { Authorization: `Bearer ${config.token}` } },
  );
  assert.equal(deleted.status, 200);
  assert.equal((await deleted.json()).deleted, true);
  const afterDelete = await request(config.game);
  assert.equal(afterDelete.snapshots.length, 1);
  assert.equal(afterDelete.stats.logicalBytes, 511);
  console.log(
    "Shared snapshot deletion passed: reservation acquired before database changes and inherited by the CLI.",
  );
  const empty = await request(config.otherGame);
  assert.equal(empty.stats.logicalBytes, 0);
  assert.equal(empty.stats.storedBytes, 0);
  const b = await ingest(config.otherGame, 27);
  const refreshed = await request(config.game);
  assert.equal(refreshed.stats.logicalBytes, 511);
  assert.equal(b.stats.logicalBytes, 527);
  assert.equal(refreshed.stats.snapshotCount, 1);
  assert.equal(b.stats.snapshotCount, 1);
  function expected(state) {
    const objects = new Set();
    for (const snapshot of state.snapshots)
      for (const file of read("trees", snapshot.treeHash).files) {
        const recipe = read("recipes", file.file_hash).recipe;
        assert.equal(recipe.type, "whole");
        objects.add(recipe.object);
      }
    return [...objects].reduce(
      (sum, hash) =>
        sum +
        statSync(
          path.join(root, "objects", hash.slice(0, 2), hash.slice(2, 4), hash),
        ).size,
      0,
    );
  }
  assert.equal(a.stats.storedBytes, expected(a));
  assert.equal(b.stats.storedBytes, expected(b));
  assert.equal(refreshed.stats.storedBytes, a.stats.storedBytes);
  assert.equal(a.stats.storageScope, "referenced");
  assert.equal(a.stats.objectCount, 2);
  for (const token of ["", config.readToken, config.gameOnlyToken])
    await libraryCleanup(token, 403);
  await libraryCleanup(
    config.token,
    404,
    "00000000-0000-4000-8000-000000000000",
  );
  const moved = await fetch(
    `http://127.0.0.1:3000${route(config.game, "/gc")}`,
    { method: "POST", headers: { Authorization: `Bearer ${config.token}` } },
  );
  assert.equal(moved.status, 409);
  const unauthorizedRepack = await fetch(
    `http://127.0.0.1:3000${route(config.game, "/repack")}`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${config.gameOnlyToken}` },
    },
  );
  assert.equal(unauthorizedRepack.status, 409);
  for (const token of ["", config.readToken, config.gameOnlyToken]) {
    const denied = await fetch(
      `http://127.0.0.1:3000/api/v1/cas/admin/libraries/${config.library}/repack`,
      { method: "POST", headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(denied.status, 403);
  }
  const invalidLibraryRepack = await fetch(
    "http://127.0.0.1:3000/api/v1/cas/admin/libraries/00000000-0000-4000-8000-000000000000/repack",
    { method: "POST", headers: { Authorization: `Bearer ${config.token}` } },
  );
  assert.equal(invalidLibraryRepack.status, 404);
  if (config.isolatedLibrary)
    await libraryCleanup(config.token, 400, config.isolatedLibrary);
  const task = await libraryCleanup();
  console.log(`SHARED_GC_TASK=${task.taskId}`);
  console.log(`SHARED_STORED_BYTES=${a.stats.storedBytes}`);
  console.log(
    "Shared statistics smoke passed: independent logical sizes, shared object union, empty game, actual stored byte lengths.",
  );
}
