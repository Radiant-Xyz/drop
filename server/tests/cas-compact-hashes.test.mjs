import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CompactHashes,
  HashIndexBudget,
} from "../server/internal/cas/compact-hashes.ts";

test("compact indices preserve exact keys and insertion order across collisions and growth", () => {
  const hashes = new CompactHashes(new HashIndexBudget(1024 * 1024));
  const hash = (n) => "12345678" + n.toString(16).padStart(56, "0");
  for (let i = 0; i < 2049; i++) hashes.add(hash(i));
  for (let i = 0; i < 2049; i++) assert.equal(hashes.has(hash(i)), true);
  assert.equal(hashes.has(hash(2050)), false);
  hashes.add(hash(1));
  assert.equal(hashes.size, 2049);
  const order = [...hashes];
  assert.equal(order[0], hash(0));
  assert.equal(order.at(-1), hash(2048));
  let seen = 0;
  for (const current of hashes) {
    assert.equal(current, hash(seen));
    if (++seen === 2049) hashes.add(hash(2049));
  }
  assert.equal(seen, 2050);
});
test("resource indices fail closed before exceeding their shared memory budget", () => {
  const hashes = new CompactHashes(new HashIndexBudget(1024));
  assert.throws(() => hashes.add("0".repeat(64)), /memory budget/);
  assert.throws(() => hashes.add("invalid"), /Invalid CAS hash/);
});
