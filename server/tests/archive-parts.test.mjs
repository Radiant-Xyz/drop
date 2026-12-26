import { test } from "node:test";
import assert from "node:assert/strict";
import { withUploadLock } from "../utils/upload-lock.ts";
import { casUploadErrorMessage } from "../utils/cas-upload-error.ts";
import {
  CasTaskRefresh,
  resolveUnavailableTaskAction,
} from "../utils/cas-task-refresh.ts";
import {
  orderArchiveFiles,
  archiveTrackKind,
  ingestOptionsForTracks,
} from "../utils/archive-parts.ts";

test("editable track selection distinguishes existing, new, blank, and unavailable tracks", () => {
  assert.equal(archiveTrackKind(" live ", ["live", "beta"]), "existing");
  assert.equal(archiveTrackKind("Live", ["live"]), "new");
  assert.equal(archiveTrackKind("nightly", []), "new");
  assert.equal(archiveTrackKind(" ", undefined), "none");
  assert.equal(archiveTrackKind("live", undefined), "unavailable");
});

test("new tracks get their first head without implicitly checking promotion for existing tracks", () => {
  const draft = {
    track: "nightly",
    tags: "v1",
    password: "",
    advanceTrackHead: false,
  };
  assert.equal(ingestOptionsForTracks(draft, ["live"]).advanceTrackHead, true);
  assert.equal(draft.advanceTrackHead, false);
  draft.track = "live";
  assert.equal(ingestOptionsForTracks(draft, ["live"]).advanceTrackHead, false);
  draft.advanceTrackHead = true;
  assert.equal(ingestOptionsForTracks(draft, ["live"]).advanceTrackHead, true);
  draft.track = "";
  assert.equal(ingestOptionsForTracks(draft).advanceTrackHead, false);
});

test("track classification follows refreshed state and never assumes an unavailable list is empty", () => {
  const draft = {
    track: "live",
    tags: "v1",
    password: "",
    advanceTrackHead: false,
  };
  assert.throws(
    () => ingestOptionsForTracks(draft),
    /Release tracks are not available/,
  );
  assert.equal(ingestOptionsForTracks(draft, []).advanceTrackHead, true);
  assert.equal(ingestOptionsForTracks(draft, ["live"]).advanceTrackHead, false);
  assert.deepEqual(draft, {
    track: "live",
    tags: "v1",
    password: "",
    advanceTrackHead: false,
  });
});

test("unavailable task action dismisses only stale restored IDs that were never live", () => {
  assert.equal(
    resolveUnavailableTaskAction({
      restoredFromStorage: true,
      hadLiveTask: false,
    }),
    "dismiss",
  );
  assert.equal(
    resolveUnavailableTaskAction({
      restoredFromStorage: false,
      hadLiveTask: false,
    }),
    "warn",
  );
  assert.equal(
    resolveUnavailableTaskAction({
      restoredFromStorage: false,
      hadLiveTask: true,
    }),
    "warn",
  );
  assert.equal(
    resolveUnavailableTaskAction({
      restoredFromStorage: true,
      hadLiveTask: true,
    }),
    "warn",
  );
});

test("failed ingestion invalidates staged-upload state immediately and only once", () => {
  const tracker = new CasTaskRefresh();
  const active = { id: "ingest", task: { success: false } };
  assert.equal(tracker.observe("game", active, []), false);
  active.task.error = { title: "Incorrect password" };
  assert.equal(tracker.observe("game", active, []), true);
  assert.equal(tracker.observe("game", active, []), false);
  assert.equal(
    tracker.observe("game", { id: "retry", task: { success: true } }, []),
    true,
  );
});

test("background ingestion completion refreshes its game without duplicating foreground events", () => {
  const tracker = new CasTaskRefresh();
  const active = { id: null, task: undefined };
  const jobs = [{ gameId: "game", taskId: "background", status: "ingesting" }];
  assert.equal(tracker.observe("game", active, jobs), false);
  jobs[0].status = "error";
  assert.equal(tracker.observe("other", active, jobs), false);
  assert.equal(tracker.observe("game", active, jobs), true);
  assert.equal(
    tracker.observe("game", { id: "background", task: { error: {} } }, jobs),
    false,
  );
  assert.equal(
    tracker.observe("game", active, [{ gameId: "game", status: "error" }]),
    false,
  );
});

test("upload errors show the API explanation instead of the generic FetchError", () => {
  const reason =
    "This track does not exist. Create it first, or explicitly select this snapshot as its active version.";
  const error = Object.assign(
    new Error('[POST] "/uploads": 400 Server Error'),
    {
      data: { message: reason },
    },
  );
  assert.equal(casUploadErrorMessage(error), reason);
  assert.equal(
    casUploadErrorMessage({
      data: { message: 400, statusMessage: "Archive too large" },
    }),
    "Archive too large",
  );
  assert.equal(
    casUploadErrorMessage(new Error("Network unavailable")),
    "Network unavailable",
  );
  assert.equal(casUploadErrorMessage("Select every part"), "Select every part");
  assert.equal(
    casUploadErrorMessage({ data: { message: "" } }),
    "Upload failed.",
  );
  assert.equal(casUploadErrorMessage(null), "Upload failed.");
});
const files = (...names) =>
  names.map((filename) => ({ filename, totalSize: 1024 }));
test("RAR volumes sort numerically, independent of picker order", () => {
  const names = Array.from({ length: 12 }, (_, i) => `Game.part${i + 1}.rar`);
  assert.deepEqual(
    orderArchiveFiles(files(...names.toReversed())).map(
      (file) => file.filename,
    ),
    names,
  );
});
test("legacy RAR and byte-split 7z/ZIP/tar sets retain complete volume order", () => {
  assert.deepEqual(
    orderArchiveFiles(files("game.r01", "game.rar", "game.r00")).map(
      (file) => file.filename,
    ),
    ["game.rar", "game.r00", "game.r01"],
  );
  for (const name of ["game.7z", "game.zip", "game.tar.gz"])
    assert.equal(
      orderArchiveFiles(files(`${name}.003`, `${name}.001`, `${name}.002`))[0]
        .filename,
      `${name}.001`,
    );
});
test("missing first/middle parts, duplicate volume numbers, and mixed archives reject", () => {
  for (const names of [
    ["g.part2.rar"],
    ["g.part1.rar", "g.part3.rar"],
    ["g.part1.rar", "g.part01.rar"],
    ["g.part1.rar", "other.part2.rar"],
    ["g.zip", "other.zip"],
    ["g.7z.002"],
    ["g.r00"],
  ])
    assert.throws(() => orderArchiveFiles(files(...names)));
});
test("single archives remain supported and unsafe manifests reject before upload", () => {
  for (const filename of ["g.zip", "g.rar", "g.7z", "g.tar.zst"])
    assert.equal(orderArchiveFiles(files(filename))[0].filename, filename);
  for (const names of [
    ["../g.zip"],
    ["dir\\g.zip"],
    ["g\0.zip"],
    ["g.part1.rar", "G.PART1.RAR"],
  ])
    assert.throws(() => orderArchiveFiles(files(...names)));
  for (const totalSize of [0, -1, Infinity, Number.MAX_SAFE_INTEGER + 1, 1.5])
    assert.throws(() => orderArchiveFiles([{ filename: "g.zip", totalSize }]));
  assert.throws(() => orderArchiveFiles(files("game.exe")));
});
test("upload writes and cleanup serialize per upload and rejection releases the lock", async () => {
  let release;
  let entered;
  const started = new Promise((resolve) => (entered = resolve));
  const blocked = new Promise((resolve) => (release = resolve));
  const events = [];
  const first = withUploadLock("same", async () => {
    events.push("write");
    entered();
    await blocked;
    throw new Error("interrupted");
  });
  const failed = assert.rejects(first, /interrupted/);
  await started;
  const second = withUploadLock("same", async () => events.push("cleanup"));
  await withUploadLock("other", async () => events.push("independent"));
  assert.deepEqual(events, ["write", "independent"]);
  release();
  await failed;
  await second;
  assert.deepEqual(events, ["write", "independent", "cleanup"]);
  await withUploadLock("same", async () => events.push("resume"));
  assert.equal(events.at(-1), "resume");
});

test("independent archives group separately while native/legacy multipart sets stay ordered", async () => {
  const { groupArchiveFiles } = await import("../utils/archive-parts.ts");
  const grouped = groupArchiveFiles(
    files(
      "game.part2.rar",
      "other.zip",
      "game.part1.rar",
      "legacy.r00",
      "legacy.rar",
      "third.7z.002",
      "third.7z.001",
    ),
  );
  assert.deepEqual(
    grouped.map((group) => group.map((file) => file.filename)),
    [
      ["game.part1.rar", "game.part2.rar"],
      ["other.zip"],
      ["legacy.rar", "legacy.r00"],
      ["third.7z.001", "third.7z.002"],
    ],
  );
  assert.throws(() =>
    groupArchiveFiles(files("valid.zip", "missing.part2.rar")),
  );
});
test("queue serializes complete jobs, skips cancelled work and continues after errors", async () => {
  const { UploadQueue } = await import("../utils/upload-queue.ts");
  const queue = new UploadQueue();
  const events = [];
  let release;
  const blocked = new Promise((resolve) => (release = resolve));
  const first = queue.enqueue("one", async () => {
    events.push("one-upload");
    await blocked;
    events.push("one-ingest");
  });
  const cancelled = queue.enqueue("cancel", async () =>
    events.push("should never run"),
  );
  const fail = queue.enqueue("fail", async () => {
    events.push("fail");
    throw Error("fixture");
  });
  const failure = assert.rejects(fail, /fixture/);
  const last = queue.enqueue("last", async () => events.push("last"));
  assert.equal(queue.cancel("cancel"), true);
  assert.equal(queue.cancel("one"), false);
  assert.deepEqual(events, ["one-upload"]);
  release();
  await Promise.all([first, cancelled, failure, last]);
  assert.deepEqual(events, ["one-upload", "one-ingest", "fail", "last"]);
});
test("queue settings trim references but preserve password whitespace and stay independent", async () => {
  const { ingestOptionsFromDraft } = await import("../utils/archive-parts.ts");
  const fixtureKey = " padded key ";
  const draft = {
    track: " stable ",
    tags: " v1, build/2 ",
    password: fixtureKey,
    advanceTrackHead: false,
  };
  const snapshot = ingestOptionsFromDraft(draft);
  draft.track = "beta";
  draft.tags = "changed";
  assert.deepEqual(snapshot, {
    track: "stable",
    tags: ["v1", "build/2"],
    advanceTrackHead: false,
  });
  assert.equal(draft.password, fixtureKey);
  assert.equal("password" in snapshot, false);
  for (const field of [
    { ...draft, track: "../bad" },
    { ...draft, tags: "bad tag" },
    { ...draft, password: "ü".repeat(2049) },
  ])
    assert.throws(() => ingestOptionsFromDraft(field));
});

test("password fields are offered only for encrypted archive formats, including volumes", async () => {
  const { archiveSupportsPassword } = await import("../utils/archive-parts.ts");
  for (const name of [
    "game.zip",
    "game.7z",
    "game.rar",
    "game.part1.rar",
    "game.7z.001",
    "game.rar.001",
    "GAME.ZIP",
  ])
    assert.equal(archiveSupportsPassword(name), true, name);
  for (const name of [
    "game.tar",
    "game.tar.gz",
    "game.tar.xz",
    "game.zip.exe",
    "game.zip/other",
  ])
    assert.equal(archiveSupportsPassword(name), false, name);
});
