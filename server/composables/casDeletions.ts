import type { TaskSyncState } from "~/utils/task-subscriptions";

export interface CasDeletionJob {
  taskId: string;
  libraryName: string;
  baseDir: string;
  status: "deleting" | "completed" | "error";
  progress: number;
  taskState?: TaskSyncState;
  error?: string;
}

const monitors = new Map<string, () => void>();
let syncPromise: Promise<void> | undefined;

function watchDeletion(job: CasDeletionJob) {
  if (monitors.has(job.taskId)) return;
  const monitor = useTaskMonitor(job.taskId);
  const stop = () => {
    stopWatch();
    monitor.stop();
    monitors.delete(job.taskId);
  };
  const update = () => {
    job.taskState = monitor.state.value;
    const task = monitor.task.value;
    if (monitor.state.value === "unavailable") {
      // Deletion tasks can finish between page load and WS attach; do not flag error
      // unless no completion status was observed.
      if (job.status === "deleting") {
        job.status = "error";
        job.error =
          monitor.message.value ??
          "Deletion task is no longer available. Check tasks or notifications for details.";
      }
      stop();
      return;
    }
    if (!task) return;
    job.progress = task.progress;
    if (task.success) job.status = "completed";
    else if (task.error) {
      job.status = "error";
      job.error = `${task.error.title}: ${task.error.description}`;
    } else return;
    stop();
  };
  const stopWatch = watch([monitor.task, monitor.state], update);
  monitors.set(job.taskId, stop);
  update();
}

export function useCasDeletions() {
  const jobs = useState<CasDeletionJob[]>("drop-cas-deletions", () => []);
  const notificationCount = computed(() => jobs.value.length);

  function trackDeletion(input: {
    taskId: string;
    libraryName: string;
    baseDir: string;
  }) {
    if (!input.taskId) return;
    const existing = jobs.value.find((job) => job.taskId === input.taskId);
    if (existing) {
      if (import.meta.client) watchDeletion(existing);
      return;
    }
    const job = reactive<CasDeletionJob>({
      taskId: input.taskId,
      libraryName: input.libraryName,
      baseDir: input.baseDir,
      status: "deleting",
      progress: 0,
    });
    jobs.value.push(job);
    if (import.meta.client) watchDeletion(job);
  }

  function dismissDeletion(taskId: string) {
    monitors.get(taskId)?.();
    const index = jobs.value.findIndex((job) => job.taskId === taskId);
    if (index >= 0) jobs.value.splice(index, 1);
  }

  function syncActiveDeletions(): Promise<void> {
    if (!import.meta.client) return Promise.resolve();
    if (!syncPromise) {
      syncPromise = $dropFetch<
        Array<{ taskId: string; libraryName: string; baseDir: string }>
      >("/api/v1/admin/library/sources/deletions")
        .then((active) => {
          for (const item of active ?? []) {
            trackDeletion(item);
          }
        })
        .catch(() => {
          // Non-admin users lack delete ACLs; ignore quietly.
        });
    }
    return syncPromise;
  }

  return {
    jobs,
    notificationCount,
    trackDeletion,
    dismissDeletion,
    syncActiveDeletions,
  };
}
