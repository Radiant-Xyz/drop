import { computed, getCurrentScope, onScopeDispose, shallowRef } from "vue";
import type { TaskMessage } from "~/server/internal/tasks";
import { WebSocketHandler } from "./ws";
import {
  TaskSubscriptions,
  type TaskSyncState,
} from "../utils/task-subscriptions";
import type { SocketState } from "../utils/reconnecting-websocket";

const websocketHandler = new WebSocketHandler("/api/v1/task");
const subscriptions = new TaskSubscriptions(websocketHandler);
const connection = shallowRef<SocketState>("connecting");
websocketHandler.listenState((state) => {
  connection.value = state;
});

export const useTaskReady = () =>
  computed(() => connection.value === "connected");
export const useTaskConnectionState = () => computed(() => connection.value);

export const useTaskMonitor = (taskId: string) => {
  const task = shallowRef<TaskMessage | undefined>();
  const state = shallowRef<TaskSyncState>("loading");
  const message = shallowRef<string | undefined>();
  if (import.meta.server) return { task, state, message, stop: () => {} };
  const release = subscriptions.watch(taskId, (view) => {
    task.value = view.task;
    state.value = view.state;
    message.value = view.message;
  });
  let released = false;
  const stop = () => {
    if (released) return;
    released = true;
    release();
  };
  if (getCurrentScope()) onScopeDispose(stop);
  return { task, state, message, stop };
};

// Preserve the existing composable API for task tables and other consumers.
export const useTask = (taskId: string): Ref<TaskMessage | undefined> =>
  useTaskMonitor(taskId).task;

export const useTaskStatusText = () => {
  const { t } = useI18n();
  const labels = computed(() => ({
    completed: t("tasks.liveStatus.completed"),
    failed: t("tasks.liveStatus.failed"),
    running: t("tasks.liveStatus.running"),
    loading: t("tasks.liveStatus.loading"),
    disconnected: t("tasks.liveStatus.disconnected"),
    unauthenticated: t("tasks.liveStatus.unauthenticated"),
    unavailable: t("tasks.liveStatus.unavailable"),
  }));
  const descriptions = computed(() => ({
    ready: "",
    loading: t("tasks.liveStatus.messages.loading"),
    disconnected: t("tasks.liveStatus.messages.disconnected"),
    unauthenticated: t("tasks.liveStatus.messages.unauthenticated"),
    unavailable: t("tasks.liveStatus.messages.unavailable"),
  }));
  return { labels, descriptions };
};
