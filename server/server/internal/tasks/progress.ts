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
  const report = (phase: string, completed: number, total: number | null) =>
    emit(plan.update(phase, completed, total));
  return {
    report,
    start: (phase: string) => report(phase, 0, null),
    complete: (phase: string) => emit(plan.complete(phase)),
    context: (phase: string): TaskRunContext => ({
      ...context,
      progress: (value: number) => {
        if (value === 0) report(phase, 0, null);
        else report(phase, value, 100);
      },
    }),
  };
}
