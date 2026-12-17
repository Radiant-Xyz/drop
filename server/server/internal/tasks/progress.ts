import {
  TaskProgressPlan,
  type TaskStageProgress,
} from "../../../utils/task-progress.ts";
import type { TaskRunContext } from "./index";
/** Declare real workflow stages; nested measured callbacks map into their stage's range. */
export function taskStages(context: TaskRunContext, phases: readonly string[]) {
  const plan = new TaskProgressPlan(phases);
  let published:
    | { phase: string; completed: number; total: number | null }
    | undefined;
  let lastTime = -Infinity;
  const emit = (value: TaskStageProgress | undefined) => {
    if (!value) return;
    const { phase, completed, total } = value;
    const now = performance.now();
    if (
      published?.phase === phase &&
      published.completed === completed &&
      published.total === total
    )
      return;
    if (
      published?.phase === phase &&
      completed !== total &&
      now - lastTime < 500
    )
      return;
    context.progress(value.overall);
    context.logger.info(
      { taskProgress: value },
      `${phase}: ${completed}${total === null ? " processed" : ` / ${total}`}`,
    );
    published = { phase, completed, total };
    lastTime = now;
  };
  const report = (phase: string, completed: number, total: number | null) => {
    try {
      emit(plan.update(phase, completed, total));
    } catch (error) {
      context.logger.warn?.(
        { phase, completed, total, error: String(error) },
        "Ignoring invalid task stage progress",
      );
    }
  };
  return {
    report,
    start: (phase: string) => report(phase, 0, null),
    complete: (phase: string) => {
      try {
        emit(plan.complete(phase));
      } catch (error) {
        context.logger.warn?.(
          { phase, error: String(error) },
          "Ignoring invalid task stage completion",
        );
      }
    },
    context: (phase: string): TaskRunContext => ({
      ...context,
      progress: (value: number) => {
        if (!Number.isFinite(value) || value < 0) {
          context.logger.warn?.(
            { phase, value },
            "Ignoring invalid child task progress",
          );
          return;
        }
        if (value === 0) {
          report(phase, 0, null);
          return;
        }
        if (value > 100 + 1e-6) {
          context.logger.warn?.(
            { phase, value },
            "Clamping out-of-range child task progress",
          );
        }
        report(phase, Math.min(100, value), 100);
      },
    }),
  };
}
