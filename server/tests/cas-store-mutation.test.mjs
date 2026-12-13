import { test } from "node:test";
import assert from "node:assert/strict";
import {
  reserveCasStoreMutation,
  ownsCasStoreMutation,
} from "../server/internal/cas/store-mutation.ts";
test("managed pool writers exclude concurrent mutations and release only their own reservation", () => {
  const release = reserveCasStoreMutation("/pool/a");
  assert.equal(typeof release, "function");
  assert.equal(reserveCasStoreMutation("/pool/a"), undefined);
  const other = reserveCasStoreMutation("/pool/b");
  assert.equal(typeof other, "function");
  assert.equal(ownsCasStoreMutation("/pool/a", release), true);
  assert.equal(ownsCasStoreMutation("/pool/b", release), false);
  release();
  const next = reserveCasStoreMutation("/pool/a");
  assert.equal(typeof next, "function");
  release();
  assert.equal(reserveCasStoreMutation("/pool/a"), undefined);
  next();
  other();
});
