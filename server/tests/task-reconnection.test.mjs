import assert from "node:assert/strict";
import { test } from "node:test";
import { ReconnectingWebSocket } from "../utils/reconnecting-websocket.ts";
import {
  TaskSubscriptions,
  taskDisplayState,
  taskLogUpdate,
} from "../utils/task-subscriptions.ts";

function harness() {
  const sockets = [];
  const timers = new Map();
  const delays = [];
  let time = 0;
  let timerId = 0;
  const transport = new ReconnectingWebSocket("ws://test/task", {
    createSocket() {
      const socket = {
        readyState: 0,
        sent: [],
        send(message) {
          assert.equal(this.readyState, 1);
          this.sent.push(message);
        },
        close() {
          this.readyState = 3;
          this.onclose?.({ code: 1000 });
        },
        open() {
          this.readyState = 1;
          this.onopen?.({});
        },
        receive(message) {
          this.onmessage?.({ data: message });
        },
        fail() {
          this.readyState = 3;
          this.onclose?.({ code: 1006 });
        },
      };
      sockets.push(socket);
      return socket;
    },
    schedule(callback, delay) {
      const id = ++timerId;
      timers.set(id, { callback, delay });
      delays.push(delay);
      return id;
    },
    cancel(id) {
      timers.delete(id);
    },
    random: () => 0,
    now: () => time,
  });
  return {
    transport,
    sockets,
    timers,
    delays,
    advance(ms) {
      time += ms;
    },
    retry() {
      assert.equal(timers.size, 1);
      const [id, timer] = timers.entries().next().value;
      timers.delete(id);
      time += timer.delay;
      timer.callback();
      return sockets.at(-1);
    },
  };
}
const snapshot = (extra = {}) => ({
  id: "ingest",
  name: "Ingest test",
  success: false,
  error: undefined,
  log: ["started"],
  progress: 5,
  actions: [],
  ...extra,
});
const send = (socket, extra) => socket.receive(JSON.stringify(snapshot(extra)));

test("reconnect replays each active subscription once, without replaying delivered one-off commands", () => {
  const h = harness();
  h.transport.subscribe("ingest", "connect/ingest");
  h.transport.subscribe("ingest", "connect/ingest");
  h.transport.send("one-off");
  h.sockets[0].open();
  assert.deepEqual(h.sockets[0].sent, ["connect/ingest", "one-off"]);
  h.sockets[0].fail();
  const next = h.retry();
  next.open();
  assert.deepEqual(next.sent, ["connect/ingest"]);
});

test("close and error events schedule only one retry and obsolete socket events are ignored", () => {
  const h = harness();
  const old = h.sockets[0];
  old.open();
  old.onerror({});
  old.onclose({ code: 1006 });
  assert.equal(h.timers.size, 1);
  const next = h.retry();
  next.open();
  const messages = [];
  h.transport.listen((m) => messages.push(m));
  old.receive("stale");
  next.receive("fresh");
  assert.deepEqual(messages, ["fresh"]);
});

test("retry backoff grows for flapping connections, is bounded, and resets after stable service", () => {
  const h = harness();
  for (let i = 0; i < 10; i++) {
    h.sockets.at(-1).open();
    h.sockets.at(-1).fail();
    h.retry();
  }
  assert.deepEqual(h.delays.slice(0, 6), [500, 1000, 2000, 4000, 8000, 15000]);
  assert.ok(h.delays.every((d) => d <= 30000));
  h.sockets.at(-1).open();
  h.advance(10000);
  h.sockets.at(-1).fail();
  assert.equal(h.delays.at(-1), 500);
});

test("offline subscriptions released before reconnect do not get resurrected", () => {
  const h = harness();
  h.sockets[0].open();
  h.transport.subscribe("old", "connect/old");
  h.sockets[0].fail();
  h.transport.unsubscribe("old", "disconnect/old");
  h.transport.subscribe("new", "connect/new");
  const next = h.retry();
  next.open();
  assert.deepEqual(next.sent, ["connect/new"]);
});

test("initial messages are delivered to late listeners exactly once", () => {
  const h = harness();
  h.sockets[0].open();
  h.sockets[0].receive("connect");
  const first = [];
  const second = [];
  h.transport.listen((m) => first.push(m));
  h.transport.listen((m) => second.push(m));
  assert.deepEqual(first, ["connect"]);
  assert.deepEqual(second, []);
});

test("authentication refusal stops retries rather than hammering the server", () => {
  const h = harness();
  const states = [];
  h.transport.listenState((s) => states.push(s));
  h.sockets[0].open();
  h.sockets[0].receive("unauthenticated");
  h.transport.reconnect();
  assert.equal(states.at(-1), "unauthenticated");
  assert.equal(h.timers.size, 0);
  assert.equal(h.sockets.length, 1);
});

test("disposal cancels pending retries and prevents reconnecting", () => {
  const h = harness();
  h.sockets[0].fail();
  h.transport.dispose();
  h.transport.reconnect();
  assert.equal(h.timers.size, 0);
  assert.equal(h.sockets.length, 1);
});

test("live task survives disconnect, then authoritative completion replaces logs after reconnect", () => {
  const h = harness();
  const tasks = new TaskSubscriptions(h.transport);
  const views = [];
  tasks.watch("ingest", (view) => views.push(view));
  assert.equal(
    taskDisplayState(views.at(-1).task, views.at(-1).state),
    "loading",
  );
  h.sockets[0].open();
  send(h.sockets[0]);
  assert.equal(
    taskDisplayState(views.at(-1).task, views.at(-1).state),
    "running",
  );
  h.sockets[0].fail();
  assert.equal(
    taskDisplayState(views.at(-1).task, views.at(-1).state),
    "disconnected",
  );
  assert.equal(views.at(-1).task.progress, 5);
  const next = h.retry();
  next.open();
  assert.equal(
    taskDisplayState(views.at(-1).task, views.at(-1).state),
    "loading",
  );
  send(next, { success: true, progress: 100, log: ["started", "finished"] });
  assert.equal(
    taskDisplayState(views.at(-1).task, views.at(-1).state),
    "completed",
  );
  assert.deepEqual(views.at(-1).task.log, ["started", "finished"]);
});

test("multiple consumers share one subscription; completing a task does not orphan either consumer", () => {
  const h = harness();
  const tasks = new TaskSubscriptions(h.transport);
  const a = [];
  const b = [];
  const releaseA = tasks.watch("ingest", (v) => a.push(v));
  const releaseB = tasks.watch("ingest", (v) => b.push(v));
  h.sockets[0].open();
  assert.deepEqual(h.sockets[0].sent, ["connect/ingest"]);
  send(h.sockets[0], { success: true, progress: 100 });
  h.sockets[0].receive("disconnect/ingest");
  assert.equal(a.at(-1).task.success, true);
  assert.equal(b.at(-1).task.success, true);
  releaseA();
  assert.deepEqual(h.sockets[0].sent, ["connect/ingest"]);
  releaseB();
  assert.deepEqual(h.sockets[0].sent, ["connect/ingest", "disconnect/ingest"]);
  h.sockets[0].fail();
  const next = h.retry();
  next.open();
  assert.deepEqual(next.sent, []);
});

test("log deltas append, but reset snapshots replace without duplication", () => {
  const h = harness();
  const tasks = new TaskSubscriptions(h.transport);
  let view;
  tasks.watch("ingest", (v) => {
    view = v;
  });
  h.sockets[0].open();
  send(h.sockets[0]);
  send(h.sockets[0], { log: ["next"] });
  assert.deepEqual(view.task.log, ["started", "next"]);
  send(h.sockets[0], { reset: true, log: ["started", "next"] });
  assert.deepEqual(view.task.log, ["started", "next"]);
});

test("unknown or forbidden tasks show unavailable instead of running or failed ingestion", () => {
  const h = harness();
  const tasks = new TaskSubscriptions(h.transport);
  let view;
  tasks.watch("ingest", (v) => {
    view = v;
  });
  h.sockets[0].open();
  h.sockets[0].receive("error/ingest/Unknown task/Not found or not permitted.");
  assert.equal(view.task, undefined);
  assert.equal(taskDisplayState(view.task, view.state), "unavailable");
  assert.match(view.message, /Not found or not permitted/);
});

test("unavailable tasks stop replaying on reconnect and stay unavailable across disconnects", () => {
  const h = harness();
  const tasks = new TaskSubscriptions(h.transport);
  const views = [];
  tasks.watch("stale-task", (v) => views.push(v));
  h.sockets[0].open();
  assert.deepEqual(h.sockets[0].sent, ["connect/stale-task"]);
  h.sockets[0].receive(
    "error/stale-task/Unknown task/Drop couldn't find the task you're looking for.",
  );
  assert.equal(views.at(-1).state, "unavailable");

  h.sockets[0].fail();
  assert.equal(views.at(-1).state, "unavailable");
  const next = h.retry();
  next.open();
  assert.equal(views.at(-1).state, "unavailable");
  assert.deepEqual(next.sent, []);
});

test("missing data is never running, and actual task failures remain failures", () => {
  assert.equal(taskDisplayState(undefined, "ready"), "loading");
  assert.equal(taskDisplayState(undefined, "disconnected"), "disconnected");
  assert.equal(
    taskDisplayState(
      snapshot({
        error: { title: "Archive error", description: "Bad checksum" },
      }),
      "ready",
    ),
    "failed",
  );
});

test("returning online expedites one pending reconnect without creating parallel sockets", () => {
  const h = harness();
  h.sockets[0].fail();
  h.transport.reconnect();
  h.transport.reconnect();
  assert.equal(h.timers.size, 0);
  assert.equal(h.sockets.length, 2);
});

test("policy close codes are terminal and cannot trigger retry loops", () => {
  const h = harness();
  const states = [];
  h.transport.listenState((s) => states.push(s));
  h.sockets[0].onclose({ code: 1008 });
  h.transport.reconnect();
  assert.equal(states.at(-1), "unauthenticated");
  assert.equal(h.timers.size, 0);
});

test("unsent queued commands survive a send failure, while successfully sent commands do not replay", () => {
  const h = harness();
  h.transport.send("first");
  h.transport.send("second");
  const first = h.sockets[0];
  const send = first.send.bind(first);
  first.send = (message) => {
    if (message === "second") throw new Error("connection lost");
    send(message);
  };
  first.open();
  assert.deepEqual(first.sent, ["first"]);
  const next = h.retry();
  next.open();
  assert.deepEqual(next.sent, ["second"]);
});

test("a queued broadcast after catch-up does not resend logs already seen by a reconnecting viewer", () => {
  const h = harness();
  const tasks = new TaskSubscriptions(h.transport);
  let view;
  tasks.watch("ingest", (v) => {
    view = v;
  });
  h.sockets[0].open();
  const current = snapshot({ log: ["started", "chunk written"], reset: true });
  h.sockets[0].receive(JSON.stringify(current));
  const caughtUpOffset = current.log.length;
  h.sockets[0].receive(JSON.stringify(taskLogUpdate(current, caughtUpOffset)));
  assert.deepEqual(view.task.log, ["started", "chunk written"]);
  current.log.push("finished");
  h.sockets[0].receive(JSON.stringify(taskLogUpdate(current, caughtUpOffset)));
  assert.deepEqual(view.task.log, ["started", "chunk written", "finished"]);
});

test("each viewer receives only its own unseen log tail", () => {
  const current = snapshot({ log: ["one", "two", "three"] });
  assert.deepEqual(taskLogUpdate(current, 1).log, ["two", "three"]);
  assert.deepEqual(taskLogUpdate(current, 3).log, []);
  assert.deepEqual(taskLogUpdate(current, 0).log, ["one", "two", "three"]);
});

test("explicit reset broadcasts include the complete log and leave the source immutable", () => {
  const current = snapshot({ log: ["one", "two"] });
  const update = taskLogUpdate(current, 2, true);
  assert.equal(update.reset, true);
  assert.deepEqual(update.log, ["one", "two"]);
  update.log.push("client copy");
  assert.deepEqual(current.log, ["one", "two"]);
});
