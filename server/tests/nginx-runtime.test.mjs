import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { createNginxRuntimePrefix } from "../server/internal/services/services/nginx-runtime.ts";

const testBaseDir = fs.mkdtempSync(path.join(os.tmpdir(), "drop-nginx-test-"));

after(() => {
  fs.rmSync(testBaseDir, { recursive: true, force: true });
});

test("non-root nginx runtime prefix uses mode 0700 and cleans up idempotently", () => {
  const { prefix, cleanup } = createNginxRuntimePrefix({
    baseDir: testBaseDir,
    uid: 1000,
  });

  assert.equal(path.dirname(prefix), testBaseDir);
  assert.ok(path.basename(prefix).startsWith("drop-nginx-"));
  assert.equal(fs.statSync(prefix).mode & 0o777, 0o700);

  const bodyDir = path.join(prefix, "client_body");
  fs.mkdirSync(bodyDir, { recursive: true });
  fs.writeFileSync(path.join(bodyDir, "0000000001"), "payload");

  cleanup();
  assert.equal(fs.existsSync(prefix), false);

  // Calling cleanup again must be a safe no-op.
  assert.doesNotThrow(() => cleanup());
});

test("root nginx runtime prefix uses mode 0755 for worker traversal", () => {
  const { prefix, cleanup } = createNginxRuntimePrefix({
    baseDir: testBaseDir,
    uid: 0,
  });

  try {
    assert.equal(fs.statSync(prefix).mode & 0o777, 0o755);
  } finally {
    cleanup();
  }
  assert.equal(fs.existsSync(prefix), false);
});

test("concurrent calls produce unique runtime prefix directories", () => {
  const first = createNginxRuntimePrefix({ baseDir: testBaseDir, uid: 1000 });
  const second = createNginxRuntimePrefix({ baseDir: testBaseDir, uid: 1000 });

  try {
    assert.notEqual(first.prefix, second.prefix);
    assert.equal(fs.existsSync(first.prefix), true);
    assert.equal(fs.existsSync(second.prefix), true);
  } finally {
    first.cleanup();
    second.cleanup();
  }
});
