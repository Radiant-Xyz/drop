import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { physicalStoreIdentity } from "../server/internal/cas/store-identity.ts";
import {
  reserveCasStoreMutation,
  bindCasStoreMutation,
  hasCasStoreMutation,
} from "../server/internal/cas/store-mutation.ts";

test("physical identity follows a pool across renames and differs for other pools", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "drop-pool-identity-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const first = path.join(root, "first");
  const next = path.join(root, "next");
  await fs.mkdir(first);
  const identity = await physicalStoreIdentity(first);
  await fs.rename(first, next);
  assert.equal(await physicalStoreIdentity(next), identity);
  await fs.mkdir(first);
  assert.notEqual(await physicalStoreIdentity(first), identity);
});

test("physical reservations reject another owner and release only their own keys", () => {
  const first = reserveCasStoreMutation("first");
  const second = reserveCasStoreMutation("second");
  assert.ok(bindCasStoreMutation("pool", first));
  assert.equal(bindCasStoreMutation("pool", second), false);
  first();
  assert.ok(bindCasStoreMutation("pool", second));
  first();
  assert.equal(hasCasStoreMutation("pool"), true);
  second();
  assert.equal(hasCasStoreMutation("pool"), false);
});
