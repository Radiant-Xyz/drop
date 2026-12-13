import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  rarFixtureParts,
  encryptedArchiveFixtures,
} from "./archive-fixtures.mjs";

// Only the container smoke runner supplies synthetic tokens and fixture-game IDs.
const config = JSON.parse(readFileSync(0, "utf8"));
const base = process.argv[2] ?? "http://127.0.0.1:3000";
const parts = rarFixtureParts(process.argv[3] ?? "/tmp/drop-cas-fixtures");
const route = (game, suffix = "") => `/api/v1/cas/admin/games/${game}${suffix}`;
async function request(path, options = {}, status = 200) {
  const response = await fetch(base + path, {
    ...options,
    headers: { Authorization: `Bearer ${config.token}`, ...options.headers },
    signal: AbortSignal.timeout(15000),
  });
  assert.equal(response.status, status, `${options.method ?? "GET"} ${path}`);
  return response;
}
async function json(path, body, status = 200, headers = {}) {
  return (
    await request(
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      },
      status,
    )
  ).json();
}
async function state(game) {
  return (await request(route(game))).json();
}
async function register(game, selected = parts, options) {
  return json(route(game, "/uploads"), {
    options,
    files: selected
      .map((part) => ({ filename: part.filename, totalSize: part.data.length }))
      .toReversed(),
  });
}
async function chunk(
  game,
  id,
  part,
  offset = 0,
  end = part.data.length,
  status = 200,
  headers = {},
) {
  return request(
    route(game, "/upload"),
    {
      method: "POST",
      headers: {
        "x-upload-id": id,
        "x-file-name": encodeURIComponent(part.filename),
        "x-total-size": String(part.data.length),
        "x-chunk-offset": String(offset),
        "x-is-final": end === part.data.length ? "1" : "0",
        ...headers,
      },
      body: part.data.subarray(offset, end),
    },
    status,
  );
}
async function until(description, probe) {
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out: ${description}`);
}
const manifest = {
  files: parts.map((part) => ({
    filename: part.filename,
    totalSize: part.data.length,
  })),
};
for (const suffix of ["/uploads", "/upload", "/ingest"]) {
  await request(
    route(config.game, suffix),
    {
      method: "POST",
      headers: { Authorization: "", "Content-Type": "application/json" },
      body: JSON.stringify(manifest),
    },
    403,
  );
  await request(
    route(config.game, suffix),
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.readToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(manifest),
    },
    403,
  );
}
await json(
  route(config.game, "/uploads"),
  { files: [{ filename: "../unsafe.zip", totalSize: 1 }] },
  400,
);
await json(
  route(config.game, "/uploads"),
  {
    files: [parts[0], parts[2]].map((part) => ({
      filename: part.filename,
      totalSize: part.data.length,
    })),
  },
  400,
);
const savedOptions = { tags: ["multipart-smoke"], advanceTrackHead: false };
const upload = await register(config.game, parts, savedOptions);
assert.deepEqual(
  (await state(config.game)).stagedUploads.find(
    (row) => row.uploadId === upload.uploadId,
  ).options,
  savedOptions,
);
assert.equal(upload.files[0].filename, parts[0].filename);
await json(route(config.game, "/ingest"), { uploadId: upload.uploadId }, 409);
await chunk(config.otherGame, upload.uploadId, parts[0], 0, 1024, 404);
await chunk(
  config.game,
  upload.uploadId,
  { ...parts[0], filename: "not-in-manifest.rar" },
  0,
  1024,
  409,
);
// Concurrent stale clients must not append the same bytes twice.
const outcomes = await Promise.all(
  [0, 1].map(async () => {
    const r = await fetch(base + route(config.game, "/upload"), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "x-upload-id": upload.uploadId,
        "x-file-name": parts[0].filename,
        "x-total-size": String(parts[0].data.length),
        "x-chunk-offset": "0",
        "x-is-final": "0",
      },
      body: parts[0].data.subarray(0, 2048),
    });
    await r.arrayBuffer();
    return r.status;
  }),
);
assert.deepEqual(outcomes.sort(), [200, 409]);
let staged = (await state(config.game)).stagedUploads.find(
  (row) => row.uploadId === upload.uploadId,
);
assert.equal(staged.parts[0].uploadedBytes, 2048);
const stale = await chunk(config.game, upload.uploadId, parts[0], 0, 2048, 409);
assert.equal((await stale.json()).data.expectedOffset, 2048);
await chunk(
  config.game,
  upload.uploadId,
  parts[0],
  2048,
  parts[0].data.length,
  409,
  { "x-resume-head-sha256": "0".repeat(64) },
);
const hash = createHash("sha256")
  .update(parts[0].data.subarray(0, 2048))
  .digest("hex");
await chunk(
  config.game,
  upload.uploadId,
  parts[0],
  2048,
  parts[0].data.length,
  200,
  { "x-resume-head-sha256": hash, "x-resume-tail-sha256": hash },
);
await json(route(config.game, "/ingest"), { uploadId: upload.uploadId }, 409);
for (const part of parts.slice(1))
  await chunk(config.game, upload.uploadId, part);
staged = (await state(config.game)).stagedUploads.find(
  (row) => row.uploadId === upload.uploadId,
);
assert.equal(staged.status, "ready");
assert.ok(staged.parts.every((part) => part.complete));
assert.deepEqual(staged.options, savedOptions);
await json(route(config.game, "/ingest"), {
  uploadId: upload.uploadId,
});
await until("multipart snapshot and staging cleanup", async () => {
  const result = await state(config.game);
  return (
    result.snapshots.some((snapshot) => snapshot.fileCount === 9) &&
    !result.stagedUploads.some((row) => row.uploadId === upload.uploadId)
  );
});
// Omitted final volumes and damaged headers must retain staging, publish no tree.
for (const badParts of [
  parts.slice(0, -1),
  parts.map((part, index) => {
    const data = Buffer.from(part.data);
    if (index === 0) data[12] ^= 1;
    return { ...part, data };
  }),
]) {
  const bad = await register(config.otherGame, badParts);
  for (const part of badParts)
    await chunk(config.otherGame, bad.uploadId, part);
  await json(route(config.otherGame, "/ingest"), { uploadId: bad.uploadId });
  await until("failed ingest returns archive to ready", async () => {
    const result = await state(config.otherGame);
    assert.equal(result.snapshots.length, 0);
    return (
      result.stagedUploads.find((row) => row.uploadId === bad.uploadId)
        ?.status === "ready"
    );
  });
  await request(route(config.otherGame, `/uploads/${bad.uploadId}`), {
    method: "DELETE",
  });
}
// A public test-only key creates an AES ZIP fixture. Production passwords travel
// exclusively in the ingest request body and the helper's private stdin pipe.
const zipRoot = mkdtempSync(path.join(tmpdir(), "drop-upload-zip-"));
try {
  const key = "zip-upload-fixture";
  writeFileSync(
    path.join(zipRoot, "password-fixture.txt"),
    "ZIP password fixture contents",
  );
  const zipPath = path.join(zipRoot, "protected.zip");
  assert.equal(
    spawnSync(
      "7z",
      [
        "a",
        "-tzip",
        "-mem=AES256",
        "-p" + key,
        zipPath,
        "password-fixture.txt",
      ],
      { cwd: zipRoot, stdio: "ignore" },
    ).status,
    0,
  );
  const zip = { filename: "protected.zip", data: readFileSync(zipPath) };
  const upload = await register(config.otherGame, [zip]);
  await chunk(config.otherGame, upload.uploadId, zip);
  for (const password of [undefined, "wrong fixture key"]) {
    await json(route(config.otherGame, "/ingest"), {
      uploadId: upload.uploadId,
      password,
    });
    await until(
      "wrong ZIP password retains staged upload and publishes no snapshot",
      async () => {
        const result = await state(config.otherGame);
        assert.equal(result.snapshots.length, 0);
        assert.ok(!JSON.stringify(result.stagedUploads).includes(key));
        return (
          result.stagedUploads.find((row) => row.uploadId === upload.uploadId)
            ?.status === "ready"
        );
      },
    );
  }
  for (const password of [123, "x".repeat(4097)])
    await json(
      route(config.otherGame, "/ingest"),
      { uploadId: upload.uploadId, password },
      400,
    );
  await json(route(config.otherGame, "/ingest"), {
    uploadId: upload.uploadId,
    password: key,
    tags: ["encrypted-zip"],
  });
  await until(
    "ZIP password retry succeeds without retransmitting uploaded bytes",
    async () => {
      const result = await state(config.otherGame);
      return (
        result.snapshots.some((row) => row.fileCount === 1) &&
        !result.stagedUploads.some((row) => row.uploadId === upload.uploadId)
      );
    },
  );
  // Grouping an upload must not move an existing head, unless explicitly requested.
  const original = (await state(config.game)).snapshots[0].treeHash;
  await json(route(config.game, "/tracks"), {
    name: "stable",
    treeHash: original,
  });
  for (const advanceTrackHead of [false, true]) {
    const queuedOptions = {
      track: "stable",
      tags: [advanceTrackHead ? "promoted" : "grouped-only"],
      advanceTrackHead,
    };
    const queued = await register(config.game, [zip], queuedOptions);
    assert.deepEqual(
      (await state(config.game)).stagedUploads.find(
        (row) => row.uploadId === queued.uploadId,
      ).options,
      queuedOptions,
    );
    await chunk(config.game, queued.uploadId, zip);
    await json(route(config.game, "/ingest"), {
      uploadId: queued.uploadId,
      password: key,
    });
    await until(
      "track membership/promotion ingest completes",
      async () =>
        !(await state(config.game)).stagedUploads.some(
          (row) => row.uploadId === queued.uploadId,
        ),
    );
    const result = await state(config.game);
    const track = result.tracks.find((track) => track.name === "stable");
    const added = result.tags.find(
      (tag) => tag.name === queuedOptions.tags[0],
    ).treeHash;
    assert.notEqual(added, original);
    assert.ok(track.snapshots.some((snapshot) => snapshot.treeHash === added));
    assert.equal(track.headTreeHash, advanceTrackHead ? added : original);
  }
  const missingTrack = await json(
    route(config.game, "/uploads"),
    {
      files: [{ filename: zip.filename, totalSize: zip.data.length }],
      options: { track: "new-track", tags: [], advanceTrackHead: false },
    },
    400,
  );
  assert.match(missingTrack.message, /This track does not exist/);
  await json(
    route(config.game, "/uploads"),
    {
      files: [{ filename: zip.filename, totalSize: zip.data.length }],
      options: { tags: [], advanceTrackHead: true },
    },
    400,
  );
  console.log(
    "Queue metadata and promotion smoke passed: saved settings survive chunk updates, membership keeps the head unchanged, explicit promotion moves it, and unconfirmed new tracks reject.",
  );
} finally {
  rmSync(zipRoot, { recursive: true, force: true });
}
console.log(
  "Encrypted ZIP API smoke passed: password validation, wrong/missing password retention, and corrected-password retry without re-upload.",
);
for (const fixture of encryptedArchiveFixtures(
  process.argv[3] ?? "/tmp/drop-cas-fixtures",
)) {
  const before = (await state(config.otherGame)).snapshots.length;
  const upload = await register(config.otherGame, fixture.files);
  for (const part of fixture.files)
    await chunk(config.otherGame, upload.uploadId, part);
  for (const password of [undefined, "wrong fixture key"]) {
    await json(route(config.otherGame, "/ingest"), {
      uploadId: upload.uploadId,
      password,
    });
    await until(fixture.name + " wrong-password recovery", async () => {
      const result = await state(config.otherGame);
      assert.equal(result.snapshots.length, before);
      return (
        result.stagedUploads.find((row) => row.uploadId === upload.uploadId)
          ?.status === "ready"
      );
    });
  }
  await json(route(config.otherGame, "/ingest"), {
    uploadId: upload.uploadId,
    password: fixture.key,
    tags: [fixture.name],
  });
  await until(
    fixture.name + " successful retry without re-upload",
    async () => {
      const result = await state(config.otherGame);
      const tag = result.tags.find((tag) => tag.name === fixture.name);
      return (
        tag &&
        result.snapshots.find((row) => row.treeHash === tag.treeHash)
          ?.fileCount === fixture.fileCount &&
        !result.stagedUploads.some((row) => row.uploadId === upload.uploadId)
      );
    },
  );
}
console.log(
  "Rust archive API smoke passed: encrypted-header 7z/RAR4/RAR5, encrypted multipart RAR, wrong-password retention and successful retry without re-upload.",
);
const cancelled = await register(config.otherGame);
await chunk(config.otherGame, cancelled.uploadId, parts[0], 0, 1024);
await request(route(config.otherGame, `/uploads/${cancelled.uploadId}`), {
  method: "DELETE",
});
assert.equal((await state(config.otherGame)).stagedUploads.length, 0);
console.log(
  "Upload API smoke passed: permissions and game binding, manifest ordering, concurrent/stale offsets, verified per-part resume, complete multipart ingestion, missing/corrupt volume rejection, and whole-set cancellation.",
);

// Only the disposable fixture library is collected. The runner verifies persisted task progress.
const gc = await json(route(config.game, "/gc"), {});
assert.match(gc.taskId, /^[0-9a-f-]{36}$/);
console.log("GC_PROGRESS_TASK=" + gc.taskId);
