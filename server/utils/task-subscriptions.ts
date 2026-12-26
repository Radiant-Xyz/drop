import type { TaskMessage } from "../server/internal/tasks";
import type { SocketState } from "./reconnecting-websocket";

export type TaskSyncState =
  | "loading"
  | "ready"
  | "disconnected"
  | "unauthenticated"
  | "unavailable";
export type TaskView = {
  task: TaskMessage | undefined;
  state: TaskSyncState;
  message: string | undefined;
};

/** A viewer joining during a pending broadcast has already received its catch-up logs. */
export function taskLogUpdate(
  snapshot: TaskMessage,
  offset: number,
  reset = false,
): TaskMessage {
  return { ...snapshot, reset, log: snapshot.log.slice(reset ? 0 : offset) };
}
type Transport = {
  listen: (listener: (message: string) => void) => unknown;
  listenState: (listener: (state: SocketState) => void) => unknown;
  subscribe: (key: string, message: string) => void;
  unsubscribe: (key: string, message?: string) => void;
};

export function taskDisplayState(
  task: TaskMessage | undefined,
  state: TaskSyncState,
) {
  if (state === "unavailable" || state === "unauthenticated") return state;
  if (task?.success) return "completed";
  if (task?.error) return "failed";
  if (state !== "ready") return state;
  return task ? "running" : "loading";
}

/** Keeps subscriptions and task snapshots independent of Vue and browser storage. */
export class TaskSubscriptions {
  private connection: SocketState = "connecting";
  private entries = new Map<
    string,
    { view: TaskView; listeners: Set<(view: TaskView) => void> }
  >();
  private transport: Transport;

  constructor(transport: Transport) {
    this.transport = transport;
    transport.listenState((state) => {
      this.connection = state;
      for (const entry of this.entries.values()) {
        if (entry.view.state === "unavailable") continue;
        entry.view.state = this.initialState();
        entry.view.message = undefined;
        this.notify(entry);
      }
    });
    transport.listen((message) => this.receive(message));
  }

  private initialState(): TaskSyncState {
    if (this.connection === "unauthenticated") return "unauthenticated";
    return this.connection === "disconnected" ? "disconnected" : "loading";
  }

  private notify(entry: {
    view: TaskView;
    listeners: Set<(view: TaskView) => void>;
  }) {
    for (const listener of entry.listeners) listener({ ...entry.view });
  }

  watch(id: string, listener: (view: TaskView) => void) {
    let entry = this.entries.get(id);
    if (!entry) {
      entry = {
        view: {
          task: undefined,
          state: this.initialState(),
          message: undefined,
        },
        listeners: new Set(),
      };
      this.entries.set(id, entry);
      // Register before sending so immediate catch-up messages cannot be lost.
      entry.listeners.add(listener);
      listener({ ...entry.view });
      this.transport.subscribe(id, `connect/${id}`);
    } else {
      entry.listeners.add(listener);
      listener({ ...entry.view });
    }
    return () => {
      entry.listeners.delete(listener);
      if (!entry.listeners.size) {
        this.transport.unsubscribe(id, `disconnect/${id}`);
        this.entries.delete(id);
      }
    };
  }

  private receive(message: string) {
    if (message === "connect") return;
    if (message.startsWith("disconnect/")) {
      // Completion disconnects the live subscription, but must not invalidate shared refs.
      return;
    }
    if (message.startsWith("error/")) {
      const [, id, title, ...description] = message.split("/");
      const entry = this.entries.get(id);
      if (!entry) return;
      this.transport.unsubscribe(id);
      entry.view = {
        task: undefined,
        state: "unavailable",
        message: `${title}: ${description.join("/")}`,
      };
      this.notify(entry);
      return;
    }
    let update: TaskMessage;
    try {
      update = JSON.parse(message) as TaskMessage;
    } catch {
      return;
    }
    if (!update || typeof update.id !== "string" || !Array.isArray(update.log))
      return;
    const entry = this.entries.get(update.id);
    if (!entry) return;
    const previous = entry.view.task;
    // First message after every reconnect is an authoritative snapshot, not another log delta.
    const replace = entry.view.state !== "ready" || !previous || update.reset;
    entry.view = {
      task: {
        ...update,
        log: replace ? [...update.log] : [...previous.log, ...update.log],
      },
      state: "ready",
      message: undefined,
    };
    this.notify(entry);
  }
}
