import { test } from "node:test";
import assert from "node:assert/strict";
import {
  casMaintenanceReporter,
  gcProgressStages,
  libraryGcProgressStages,
  libraryRepackProgressStages,
  snapshotRepackProgressStages,
  snapshotVerifyProgressStages,
  deepSnapshotVerifyProgressStages,
  verifyProgressStages,
  deepVerifyProgressStages,
  repackProgressStages,
  ingestProgressStages,
} from "../utils/cas-maintenance-progress.ts";
test("GC has thirteen work stages and marks completion without losing an unthrottled scan count", () => {
  assert.equal(gcProgressStages.length, 13);
  const events = [];
  const report = casMaintenanceReporter(
    (event) => events.push(event),
    () => 0,
  );
  report({ phase: "gc.clean_temporary", completed: 0, total: null });
  report({ phase: "gc.clean_temporary", completed: 999, total: null });
  report({ phase: "gc.complete", completed: 1, total: 1 });
  report({ phase: "stats.refs", completed: 0, total: 1 });
  report({ phase: "stats.save", completed: 1, total: 1 });
  assert.equal(events.at(-1).overall, 100);
  assert.ok(
    events.every(
      (event, index) => !index || event.overall >= events[index - 1].overall,
    ),
  );
  assert.ok(events.some((e) => e.phase === "gc.complete"));
  assert.equal(verifyProgressStages.length, 6);
  assert.equal(deepVerifyProgressStages.length, 7);
  assert.equal(repackProgressStages.length, 18);
  assert.equal(ingestProgressStages.length, 7);
});
test("game verification omits whole-store discovery and retains monotonic exact object progress", () => {
  assert.equal(snapshotVerifyProgressStages.length, 4);
  assert.equal(deepSnapshotVerifyProgressStages.length, 5);
  const events = [];
  const report = casMaintenanceReporter(
    (e) => events.push(e),
    () => 1000,
    snapshotVerifyProgressStages,
  );
  for (const event of [
    { phase: "verify.trees", completed: 1, total: 1 },
    { phase: "verify.recipes", completed: 0, total: null },
    { phase: "verify.recipes", completed: 2, total: 2 },
    { phase: "verify.chains", completed: 2, total: 2 },
    { phase: "verify.objects", completed: 0, total: 2 },
    { phase: "verify.objects", completed: 2, total: 2 },
  ])
    report(event);
  assert.equal(events.at(-1).overall, 100);
  assert.ok(events.every((e, i) => !i || e.overall >= events[i - 1].overall));
});

test("library cleanup finishes after cache invalidation; scoped optimization has no hidden GC stages", () => {
  assert.equal(libraryGcProgressStages.length, 10);
  assert.equal(snapshotRepackProgressStages.length, 9);
  assert.ok(
    !snapshotRepackProgressStages.some((phase) => phase.startsWith("gc.")),
  );
  const events = [];
  const report = casMaintenanceReporter(
    (event) => events.push(event),
    () => 1000,
    libraryGcProgressStages,
    libraryRepackProgressStages,
  );
  report({ phase: "gc.clean_temporary", completed: 10, total: 10 });
  report({ phase: "gc.complete", completed: 1, total: 1 });
  report({ phase: "stats.invalidate", completed: 0, total: 1 });
  assert.ok(events.at(-1).overall < 100);
  report({ phase: "stats.invalidate", completed: 1, total: 1 });
  assert.equal(events.at(-1).overall, 100);
  assert.ok(events.every((e, i) => !i || e.overall >= events[i - 1].overall));
});

test("library-wide optimization reports all five algorithm stages then cache invalidation", () => {
  assert.equal(libraryRepackProgressStages.length, 6);
  const events = [];
  const report = casMaintenanceReporter(
    (e) => events.push(e),
    () => 1000,
    libraryRepackProgressStages,
  );
  for (const phase of libraryRepackProgressStages)
    report({ phase, completed: 1, total: 1 });
  assert.equal(events.at(-1).overall, 100);
  assert.ok(events.every((e, i) => !i || e.overall >= events[i - 1].overall));
  assert.ok(events.every((e) => !e.phase.startsWith("gc.")));
});
