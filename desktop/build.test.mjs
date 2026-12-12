import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./build.mjs";

test("frontend subprocess failures reject instead of allowing stale artifacts to be packaged", async () => {
  await assert.rejects(
    run(process.execPath, ["-e", "process.exit(17)"]),
    /exit 17/,
  );
});

test("missing frontend tools fail the build", async () => {
  await assert.rejects(run("drop-test-missing-build-command", []), {
    code: "ENOENT",
  });
});

test("successful frontend subprocesses complete", async () => {
  await run(process.execPath, ["-e", "process.exit(0)"]);
});
