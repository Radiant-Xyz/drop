import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesTypedConfirmation } from "../utils/confirm-typed-match.ts";

test("matchesTypedConfirmation enforces case-sensitive resource names with whitespace trimming", () => {
  assert.equal(matchesTypedConfirmation("My Library", "My Library"), true);
  assert.equal(matchesTypedConfirmation("  My Library \n", "My Library"), true);
  assert.equal(matchesTypedConfirmation("My Library", " My Library "), true);

  assert.equal(matchesTypedConfirmation("my library", "My Library"), false);
  assert.equal(matchesTypedConfirmation("My", "My Library"), false);
  assert.equal(matchesTypedConfirmation("", "My Library"), false);
  assert.equal(matchesTypedConfirmation("anything", ""), false);
  assert.equal(matchesTypedConfirmation("", ""), false);
});

test("matchesTypedConfirmation falls back to exact match for whitespace-only names", () => {
  assert.equal(matchesTypedConfirmation("   ", "   "), true);
  assert.equal(matchesTypedConfirmation(" ", "   "), false);
  assert.equal(matchesTypedConfirmation("", "   "), false);
});
