import { test } from "node:test";
import assert from "node:assert/strict";
import {
  libraryManagementTarget,
  libraryManagementLink,
} from "../utils/library-management.ts";
test("Manage deep links open the requested library and preserve legacy task anchors", () => {
  assert.equal(libraryManagementTarget("library-one", ""), "library-one");
  assert.equal(
    libraryManagementTarget(undefined, "#cas-library-two"),
    "library-two",
  );
  assert.equal(
    libraryManagementTarget("new-library", "#cas-old-library"),
    "new-library",
  );
  assert.equal(
    libraryManagementLink("library-one"),
    "/admin/library/sources?manage=library-one",
  );
});
test("invalid or ambiguous deep links cannot select a library", () => {
  for (const query of ["../other", "", ["one", "two"], null, {}])
    assert.equal(libraryManagementTarget(query, ""), undefined);
  assert.equal(libraryManagementTarget(undefined, "#other"), undefined);
  assert.equal(libraryManagementTarget(undefined, "#cas-../other"), undefined);
});
