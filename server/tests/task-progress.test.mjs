import { test } from "node:test";
import assert from "node:assert/strict";
import {
  TaskProgressPlan,
  latestTaskStageProgress,
} from "../utils/task-progress.ts";
import { taskStages } from "../server/internal/tasks/progress.ts";
test("overall stage completion never resets when the next stage begins", () => {
  const plan = new TaskProgressPlan(["scan", "read", "save"]);
  const events = [
    plan.update("scan", 0, null),
    plan.update("scan", 150, null),
    plan.complete("scan"),
    plan.update("read", 0, 10),
    plan.update("read", 5, 10),
    plan.update("read", 10, 10),
    plan.update("save", 0, 1),
    plan.complete("save"),
  ];
  assert.ok(
    events.every(
      (event, index) =>
        index === 0 || event.overall >= events[index - 1].overall,
    ),
  );
  assert.ok(Math.abs(events[3].overall - 100 / 3) < 1e-10);
  assert.equal(events.at(-1).overall, 100);
  assert.equal(plan.update("read", 10, 10), undefined);
});
test("parallel late samples cannot move either the count or overall progress backward", () => {
  const plan = new TaskProgressPlan(["objects"]);
  assert.equal(plan.update("objects", 100, 200).overall, 50);
  assert.equal(plan.update("objects", 90, 200), undefined);
  assert.equal(plan.complete("objects").overall, 100);
  for (const args of [
    ["other", 0, null],
    ["objects", NaN, 10],
    ["objects", -1, null],
    ["objects", 11, 10],
  ])
    assert.throws(() => plan.update(...args));
  assert.throws(() => new TaskProgressPlan([]));
  assert.throws(() => new TaskProgressPlan(["a", "a"]));
});
test("shared stage contexts map measured child progress into overall progress and preserve task log replay", () => {
  const progress = [];
  const logs = [];
  const context = {
    progress: (value) => progress.push(value),
    logger: { info: (value) => logs.push(JSON.stringify(value)) },
    addAction: () => {},
  };
  const stages = taskStages(context, ["Downloading", "Saving"]);
  stages.start("Downloading");
  stages.context("Downloading").progress(100);
  stages.start("Saving");
  stages.complete("Saving");
  assert.deepEqual(progress, [0, 50, 50, 100]);
  assert.equal(latestTaskStageProgress(logs).overall, 100);
  assert.equal(latestTaskStageProgress(["invalid"]), undefined);
});
test("taskStages clamps float overshoot and warns without failing on invalid progress", () => {
  const progress = [];
  const warnings = [];
  const context = {
    progress: (value) => progress.push(value),
    logger: {
      info: () => {},
      warn: (meta, message) => warnings.push({ meta, message }),
    },
    addAction: () => {},
  };
  const stages = taskStages(context, ["Downloading", "Saving"]);
  stages.start("Downloading");
  const child = stages.context("Downloading");
  // Simulate IEEE-754 accumulation across 11 items: 100.00000000000001
  child.progress((100 / 11) * 11 + 1e-14);
  assert.equal(progress.at(-1), 50);
  assert.equal(warnings.length, 0);

  // Invalid progress updates must warn rather than throw.
  assert.doesNotThrow(() => {
    child.progress(NaN);
    child.progress(-5);
    child.progress(150);
    stages.report("Downloading", 11, 10);
    stages.report("Nonexistent", 1, 2);
    stages.complete("Nonexistent");
  });
  assert.equal(warnings.length, 6);
  assert.equal(progress.at(-1), 50);
});
