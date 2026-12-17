import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  extractLibraryBaseDir,
  hasOverlappingLibraryBaseDir,
  isSameOrNestedPath,
  removeCasLibraryPoolFiles,
  removeCasStoreFiles,
} from "../server/internal/cas/pool-removal.ts";

const OBJECT_HASH_A = "f92a" + "0".repeat(60);
const OBJECT_HASH_B = "f92a" + "1".repeat(60);
const RECIPE_HASH_A = "ab" + "2".repeat(62);
const TREE_HASH_A = "64" + "3".repeat(62);

async function populateValidCasStore(storeDir) {
  await fs.mkdir(path.join(storeDir, "objects", "f9", "2a"), {
    recursive: true,
  });
  await fs.mkdir(path.join(storeDir, "recipes", "ab"), { recursive: true });
  await fs.mkdir(path.join(storeDir, "trees", "64"), { recursive: true });
  await fs.writeFile(
    path.join(storeDir, "objects", "f9", "2a", OBJECT_HASH_A),
    "chunk-a",
  );
  await fs.writeFile(
    path.join(storeDir, "objects", "f9", "2a", OBJECT_HASH_B),
    "chunk-b",
  );
  await fs.writeFile(
    path.join(storeDir, "recipes", "ab", `${RECIPE_HASH_A}.json.zst`),
    "recipe-a",
  );
  await fs.writeFile(
    path.join(storeDir, "trees", "64", `${TREE_HASH_A}.json.zst`),
    "tree-a",
  );
  await fs.writeFile(path.join(storeDir, "refs.json"), "{}");
  await fs.writeFile(path.join(storeDir, ".storage-generation.json"), "{}");
  await fs.writeFile(path.join(storeDir, ".drop-cas-writer.lock"), "");
  await fs.writeFile(path.join(storeDir, ".rar-scratch-gc.lock"), "");
}

test("extractLibraryBaseDir extracts non-empty string baseDir", () => {
  assert.equal(extractLibraryBaseDir({ baseDir: "/data/cas" }), "/data/cas");
  assert.equal(
    extractLibraryBaseDir({ baseDir: "  /data/cas  " }),
    "/data/cas",
  );
  assert.equal(extractLibraryBaseDir({ baseDir: "" }), null);
  assert.equal(extractLibraryBaseDir(null), null);
  assert.equal(extractLibraryBaseDir({}), null);
});

test("isSameOrNestedPath distinguishes nested directories from sibling prefixes", () => {
  assert.equal(isSameOrNestedPath("/data/cas", "/data/cas"), true);
  assert.equal(isSameOrNestedPath("/data/cas", "/data/cas/sub"), true);
  assert.equal(isSameOrNestedPath("/data/cas/sub", "/data/cas"), true);
  assert.equal(isSameOrNestedPath("/data/cas", "/data/cas-retest"), false);
  assert.equal(isSameOrNestedPath("/data/cas-a", "/data/cas-b"), false);
});

test("hasOverlappingLibraryBaseDir detects identical, nested, and symlink-aliased stores", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "drop-cas-overlap-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const realDir = path.join(root, "real-cas");
  const childDir = path.join(realDir, "nested");
  const siblingDir = path.join(root, "real-cas-other");
  const symlinkDir = path.join(root, "alias-cas");
  await fs.mkdir(childDir, { recursive: true });
  await fs.mkdir(siblingDir, { recursive: true });
  await fs.symlink(realDir, symlinkDir);

  assert.equal(
    await hasOverlappingLibraryBaseDir(realDir, [siblingDir]),
    false,
  );
  assert.equal(await hasOverlappingLibraryBaseDir(realDir, [realDir]), true);
  assert.equal(await hasOverlappingLibraryBaseDir(realDir, [childDir]), true);
  assert.equal(await hasOverlappingLibraryBaseDir(childDir, [realDir]), true);
  assert.equal(await hasOverlappingLibraryBaseDir(realDir, [symlinkDir]), true);
});

test("removeCasStoreFiles cleans all tracked CAS files and empty shard directories", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "drop-cas-store-rm-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const storeDir = path.join(root, "games", "game-clean");
  await populateValidCasStore(storeDir);

  const progressUpdates = [];
  const res = await removeCasStoreFiles(storeDir, (update) => {
    progressUpdates.push(update);
  });

  assert.equal(res.removedFiles, 8);
  assert.ok(progressUpdates.length >= 2);
  assert.equal(progressUpdates[0].completedFiles, 0);
  assert.equal(progressUpdates.at(-1).completedFiles, 8);
  assert.equal(progressUpdates.at(-1).totalFiles, 8);
  await assert.rejects(fs.stat(storeDir));
});

test("removeCasStoreFiles preserves unrelated files, mismatched hashes, and symlinks", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "drop-cas-preserve-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const storeDir = path.join(root, "store");
  await populateValidCasStore(storeDir);

  const externalTarget = path.join(root, "outside-secret.txt");
  await fs.writeFile(externalTarget, "do-not-touch");

  const customRootFile = path.join(storeDir, "custom-notes.txt");
  const customObjFile = path.join(storeDir, "objects", "f9", "2a", "notes.txt");
  const mismatchedPrefixObj = path.join(
    storeDir,
    "objects",
    "f9",
    "2a",
    "dead" + "0".repeat(60),
  );
  const customRecipeFile = path.join(storeDir, "recipes", "ab", "manual.bak");
  const customTreeFile = path.join(storeDir, "trees", "64", "extra.json.zst");
  const symlinkPath = path.join(storeDir, "alias.txt");

  await fs.writeFile(customRootFile, "keep-root");
  await fs.writeFile(customObjFile, "keep-obj");
  await fs.writeFile(mismatchedPrefixObj, "keep-mismatched");
  await fs.writeFile(customRecipeFile, "keep-recipe");
  await fs.writeFile(customTreeFile, "keep-tree");
  await fs.symlink(externalTarget, symlinkPath);

  const res = await removeCasStoreFiles(storeDir);
  assert.equal(res.removedFiles, 8);

  // Tracked files must be gone, while unrelated files and parent dirs stay intact.
  await assert.rejects(fs.stat(path.join(storeDir, "refs.json")));
  await assert.rejects(
    fs.stat(path.join(storeDir, "objects", "f9", "2a", OBJECT_HASH_A)),
  );
  assert.equal(await fs.readFile(customRootFile, "utf8"), "keep-root");
  assert.equal(await fs.readFile(customObjFile, "utf8"), "keep-obj");
  assert.equal(
    await fs.readFile(mismatchedPrefixObj, "utf8"),
    "keep-mismatched",
  );
  assert.equal(await fs.readFile(customRecipeFile, "utf8"), "keep-recipe");
  assert.equal(await fs.readFile(customTreeFile, "utf8"), "keep-tree");
  assert.equal((await fs.lstat(symlinkPath)).isSymbolicLink(), true);
  assert.equal(await fs.readFile(externalTarget, "utf8"), "do-not-touch");
});

test("removeCasLibraryPoolFiles deletes shared pool only and keeps unrelated files", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "drop-cas-shared-rm-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const sharedDir = path.join(root, "shared");
  await populateValidCasStore(sharedDir);
  const keepFile = path.join(root, "unrelated-notes.txt");
  await fs.writeFile(keepFile, "keep me");

  const progress = [];
  const resWithLeftover = await removeCasLibraryPoolFiles(
    root,
    "shared",
    ["game-1"],
    (p) => progress.push(p),
  );
  await assert.rejects(fs.stat(sharedDir));
  assert.equal(await fs.readFile(keepFile, "utf8"), "keep me");
  assert.equal(resWithLeftover.removedFiles, 8);
  assert.equal(resWithLeftover.leftoverCount, 1);
  assert.deepEqual(resWithLeftover.leftoverPaths, ["unrelated-notes.txt"]);
  assert.equal(progress.at(-1).completedFiles, 8);

  // Clean pool removes baseDir completely and reports zero leftovers.
  await fs.rm(keepFile);
  await populateValidCasStore(sharedDir);
  const cleanRes = await removeCasLibraryPoolFiles(root, "shared", []);
  await assert.rejects(fs.stat(root));
  assert.equal(cleanRes.removedFiles, 8);
  assert.equal(cleanRes.leftoverCount, 0);
  assert.deepEqual(cleanRes.leftoverPaths, []);
});

test("removeCasLibraryPoolFiles deletes only tracked per-game stores and reports leftovers", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "drop-cas-pergame-rm-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const gameOne = path.join(root, "games", "game-one");
  const strayDir = path.join(root, "games", "detached-game");
  await populateValidCasStore(gameOne);
  await fs.mkdir(strayDir, { recursive: true });
  await fs.writeFile(path.join(strayDir, "keep.txt"), "stray");

  const res = await removeCasLibraryPoolFiles(root, "per-game", ["game-one"]);
  await assert.rejects(fs.stat(gameOne));
  assert.equal(res.removedFiles, 8);
  assert.equal(res.leftoverCount, 1);
  assert.deepEqual(res.leftoverPaths, ["games/detached-game/"]);
  assert.equal(
    await fs.readFile(path.join(strayDir, "keep.txt"), "utf8"),
    "stray",
  );
});
