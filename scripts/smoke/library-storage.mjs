import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import path from "node:path";
const config = JSON.parse(readFileSync(0, "utf8"));
const libraries = [
  { ...config.isolated, root: "/data/upload-smoke-library/games" },
  { ...config.shared, root: "/data/shared-stats-library/shared" },
];
async function request(
  library,
  token = library.token,
  status = 200,
  body = {},
  id = library.library,
) {
  const r = await fetch(
    `http://127.0.0.1:3000/api/v1/cas/admin/libraries/${id}/storage`,
    {
      method: "POST",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    },
  );
  assert.equal(r.status, status);
  return r.json();
}
function expected(root) {
  return Number(
    execFileSync("du", ["--summarize", "--block-size=1", root], {
      encoding: "utf8",
    }).split(/\s/)[0],
  );
}
function assertUsage(library, usage) {
  assert.ok(Number.isSafeInteger(usage.allocatedBytes));
  assert.equal(usage.allocatedBytes, expected(library.root));
  assert.ok(Number.isFinite(Date.parse(usage.measuredAt)));
}
if (config.mode === "start") {
  for (const lib of libraries) {
    await request(lib, null, 403);
    await request(lib, lib.readToken, 403);
    await request(lib, lib.gameOnlyToken, 403);
  }
  await request(
    libraries[0],
    libraries[0].token,
    404,
    {},
    "00000000-0000-4000-8000-000000000000",
  );
  await request(
    libraries[0],
    libraries[0].token,
    400,
    {},
    config.nonCasLibrary,
  );
  await request(libraries[0], libraries[0].token, 400, { force: "invalid" });
  for (const lib of libraries) {
    const dir = path.join(lib.root, "_measurement_fixture");
    mkdirSync(dir, { recursive: true });
    // Real allocated directory metadata gives a measurable scan without big files.
    for (let i = 0; i < 5000; i++) writeFileSync(path.join(dir, String(i)), "");
  }
  const results = await Promise.all(libraries.map((lib) => request(lib)));
  assert.ok(results.every((r) => /^[a-f0-9-]{36}$/.test(r.taskId)));
  console.log(JSON.stringify({ tasks: results.map((r) => r.taskId) }));
} else if (config.mode === "cached") {
  const results = await Promise.all(libraries.map((lib) => request(lib)));
  for (const [i, r] of results.entries()) {
    assert.equal(r.taskId, null);
    assertUsage(libraries[i], r.usage);
  }
  console.log(JSON.stringify({ usages: results.map((r) => r.usage) }));
} else if (config.mode === "invalidate") {
  for (const lib of libraries) {
    // A standalone failed write still changes the generation and clears active.
    const failed = spawnSync(
      "/usr/local/bin/downpour",
      [
        "cas",
        "tag",
        "size-cache-fixture",
        "missing-fixture-reference",
        "--store",
        lib.root === libraries[0].root
          ? path.join(lib.root, lib.game)
          : lib.root,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(failed.status, 0);
    const store =
      lib.root === libraries[0].root ? path.join(lib.root, lib.game) : lib.root;
    const generation = JSON.parse(
      readFileSync(path.join(store, ".storage-generation.json"), "utf8"),
    );
    assert.equal(generation.version, 1);
    assert.equal(generation.active, false);
  }
  const results = await Promise.all(libraries.map((lib) => request(lib)));
  for (const [i, r] of results.entries()) {
    assert.ok(r.taskId);
    assert.deepEqual(r.usage, config.previous[i]);
  }
  console.log(JSON.stringify({ tasks: results.map((r) => r.taskId) }));
} else if (config.mode === "force") {
  const first = await request(libraries[0], libraries[0].token, 200, {
    force: true,
  });
  assert.ok(first.taskId);
  assertUsage(libraries[0], first.usage);
  const concurrent = await request(libraries[0], libraries[0].token, 200, {
    force: true,
  });
  // Coalesce if the first scan is still active; either outcome must be valid.
  assert.ok(concurrent.taskId);
  console.log(
    JSON.stringify({ tasks: [...new Set([first.taskId, concurrent.taskId])] }),
  );
}
