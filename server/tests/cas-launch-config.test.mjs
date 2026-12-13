import { test } from "node:test";
import assert from "node:assert/strict";
import { hasConfiguredLaunchProfile } from "../utils/cas-launch-config.ts";

test("launch readiness excludes empty placeholder profiles and blank draft commands", () => {
  assert.equal(hasConfiguredLaunchProfile([]), false);
  assert.equal(hasConfiguredLaunchProfile([{ launches: [] }]), false);
  assert.equal(
    hasConfiguredLaunchProfile([{ launches: [{ command: "  " }] }]),
    false,
  );
});
test("a saved executable in any launch profile provides launch configuration", () => {
  assert.equal(
    hasConfiguredLaunchProfile([
      { launches: [] },
      { launches: [{ command: "bin/game.exe" }] },
    ]),
    true,
  );
});
