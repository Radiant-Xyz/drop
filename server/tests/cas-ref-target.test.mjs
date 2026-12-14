import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCasRefTarget } from "../utils/cas-ref-target.ts";
import { casStoreRefName } from "../utils/cas-store-ref.ts";

test("shared reference names separate game identity from arbitrary ref names", () => {
  assert.notEqual(
    casStoreRefName("a__b", "c", true),
    casStoreRefName("a", "b__c", true),
  );
  assert.notEqual(
    casStoreRefName("a", "release", true),
    casStoreRefName("b", "release", true),
  );
  assert.equal(casStoreRefName("a", "release", false), "release");
});

test("reference inputs preserve explicit head selection and reject invalid runtime types", () => {
  for (const body of [
    null,
    [],
    1,
    {},
    { treeHash: 1 },
    { treeHash: "hash", name: {} },
    { treeHash: "hash", setAsHead: "false" },
  ])
    assert.throws(() => parseCasRefTarget(body));
  assert.deepEqual(
    parseCasRefTarget({
      treeHash: " hash ",
      name: " track ",
      setAsHead: false,
    }),
    {
      treeHash: "hash",
      name: "track",
      setAsHead: false,
    },
  );
  assert.equal(
    parseCasRefTarget({ treeHash: "hash", setAsHead: true }).setAsHead,
    true,
  );
});
