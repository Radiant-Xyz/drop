type Task = { success?: boolean; error?: unknown };
type Upload = { gameId: string; taskId?: string; status: string };

/** Decide whether a missing task ID should auto-dismiss silently or warn in place. */
export function resolveUnavailableTaskAction(options: {
  restoredFromStorage: boolean;
  hadLiveTask: boolean;
}): "dismiss" | "warn" {
  return options.restoredFromStorage && !options.hadLiveTask
    ? "dismiss"
    : "warn";
}

/** Refresh authoritative CAS state once per finished task, including failures and background jobs. */
export class CasTaskRefresh {
  private finished = new Set<string>();

  observe(
    gameId: string,
    active: { id: string | null; task: Task | undefined },
    uploads: readonly Upload[],
  ): boolean {
    const ids = uploads
      .filter(
        (job) =>
          job.gameId === gameId &&
          (job.status === "completed" || job.status === "error"),
      )
      .map((job) => job.taskId);
    if (active.task?.success || active.task?.error)
      ids.push(active.id ?? undefined);
    let changed = false;
    for (const id of ids) {
      if (!id || this.finished.has(id)) continue;
      this.finished.add(id);
      changed = true;
    }
    return changed;
  }
}
