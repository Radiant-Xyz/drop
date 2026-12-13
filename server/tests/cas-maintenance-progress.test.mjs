import { test } from "node:test";
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  parseCasMaintenanceProgress,
  parseCasMaintenanceLine,
  latestCasMaintenanceProgress,
  casMaintenanceReporter,
} from "../utils/cas-maintenance-progress.ts";
import { readCasProcessLines } from "../server/internal/cas/process-lines.ts";
import { readCasDiskStats } from "../server/internal/cas/disk-stats.ts";
const update = (phase = "gc.scan_objects", completed = 2, total = null) => ({
  phase,
  completed,
  total,
});
test("measured progress accepts unknown totals and rejects fabricated or malformed counts", () => {
  assert.deepEqual(
    parseCasMaintenanceLine("CAS_PROGRESS " + JSON.stringify(update())),
    update(),
  );
  for (const value of [
    update("unknown"),
    update("gc.scan_objects", -1),
    update("gc.scan_objects", 3, 2),
    update("gc.scan_objects", NaN),
    { phase: "stats.objects", completed: 1 },
  ])
    assert.equal(parseCasMaintenanceProgress(value), undefined);
  assert.equal(parseCasMaintenanceLine("CAS_PROGRESS {"), undefined);
  assert.equal(parseCasMaintenanceLine("GC complete"), undefined);
});
test("sampling preserves phase boundaries and exact final counts without fake timed progress", () => {
  const events = [];
  let time = 0;
  const report = casMaintenanceReporter(
    (value) => events.push(value),
    () => time,
  );
  report(update());
  time = 100;
  report(update("gc.scan_objects", 3));
  assert.equal(events.length, 1);
  time = 500;
  report(update("gc.scan_objects", 4));
  report(update("gc.sweep_objects", 0, 4));
  report(update("gc.sweep_objects", 4, 4));
  report(update("gc.sweep_objects", 4, 4));
  assert.ok(events.every((event) => event.stages === 13));
  assert.ok(
    events.every(
      (event, index) =>
        index === 0 || event.overall >= events[index - 1].overall,
    ),
  );
  assert.deepEqual(
    events.map(({ phase, completed, total }) => ({ phase, completed, total })),
    [
      update(),
      update("gc.scan_objects", 4),
      update("gc.sweep_objects", 0, 4),
      update("gc.sweep_objects", 4, 4),
    ],
  );
});
test("phase metadata replays from stored logs and tolerates unrelated or malformed lines", () => {
  const logs = [
    JSON.stringify({ casProgress: update() }),
    "{",
    JSON.stringify({ msg: "GC finished" }),
  ];
  assert.deepEqual(latestCasMaintenanceProgress(logs), update());
  assert.equal(latestCasMaintenanceProgress(["ordinary log"]), undefined);
});
test("CLI progress survives split UTF-8 chunks, CRLF and an unterminated final line", async () => {
  const stream = new PassThrough();
  const lines = [];
  const reader = readCasProcessLines(stream, (line) => lines.push(line));
  const closed = once(reader, "close");
  const text = "CAS_PROGRESS " + JSON.stringify(update()) + "\r\nfinish é";
  const bytes = Buffer.from(text);
  for (const byte of bytes) stream.write(Buffer.from([byte]));
  stream.end();
  await closed;
  assert.equal(lines.length, 2);
  assert.deepEqual(parseCasMaintenanceLine(lines[0]), update());
  assert.equal(lines[1], "finish é");
});
test("statistics reports actual object and recipe counts, including unreadable recipes", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drop-stats-progress-"));
  try {
    await fs.mkdir(path.join(dir, "objects", "aa"), { recursive: true });
    await fs.mkdir(path.join(dir, "recipes"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "refs.json"),
      JSON.stringify({
        snapshots: { a: { total_size: 7 }, b: { total_size: 3 } },
      }),
    );
    await fs.writeFile(
      path.join(dir, "objects", "aa", "a".repeat(64)),
      Buffer.alloc(3),
    );
    await fs.writeFile(
      path.join(dir, "objects", "aa", "b".repeat(64)),
      Buffer.alloc(2),
    );
    await fs.writeFile(path.join(dir, "objects", "ignored"), "ignored");
    for (const [index, type] of ["whole", "chunked", "delta"].entries())
      await fs.writeFile(
        path.join(dir, "recipes", index + ".json.zst"),
        zlib.zstdCompressSync(
          Buffer.from(JSON.stringify({ recipe: { type } })),
        ),
      );
    await fs.writeFile(path.join(dir, "recipes", "bad.json.zst"), "not zstd");
    const events = [];
    const stats = await readCasDiskStats(dir, (event) => events.push(event));
    assert.deepEqual(stats, {
      snapshotCount: 2,
      objectCount: 2,
      storedBytes: 5,
      logicalBytes: 10,
      recipeCounts: { whole: 1, chunked: 1, delta: 1 },
    });
    assert.ok(
      events.some(
        (e) =>
          e.phase === "stats.objects" && e.completed === 1 && e.total === null,
      ),
    );
    assert.ok(
      events.some(
        (e) =>
          e.phase === "stats.objects" && e.completed === 2 && e.total === 2,
      ),
    );
    assert.deepEqual(events.at(-1), update("stats.objects", 2, 2));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
test("empty stores finish empty phases and filesystem errors do not look complete", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "drop-stats-empty-"));
  try {
    const events = [];
    const stats = await readCasDiskStats(dir, (e) => events.push(e));
    assert.equal(stats.objectCount, 0);
    assert.deepEqual(events.at(-1), update("stats.objects", 0, 0));
    await fs.writeFile(path.join(dir, "objects"), "not a directory");
    const failed = [];
    await assert.rejects(readCasDiskStats(dir, (e) => failed.push(e)));
    assert.equal(
      failed.some((e) => e.phase === "stats.objects" && e.total !== null),
      false,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
