export interface TaskStageProgress {
  phase: string;
  completed: number;
  total: number | null;
  stage: number;
  stages: number;
  overall: number;
}
/** Overall completion in declared stage units, not an estimate of elapsed time. */
export class TaskProgressPlan {
  private previous: TaskStageProgress | undefined;
  private readonly phases: readonly string[];
  constructor(phases: readonly string[]) {
    this.phases = phases;
    if (!phases.length || new Set(phases).size !== phases.length)
      throw new Error("Task stages must be nonempty and unique");
  }
  complete(phase: string) {
    const previous = this.previous?.phase === phase ? this.previous : undefined;
    const done = previous ? (previous.total ?? previous.completed) : 1;
    return this.update(phase, done, done);
  }

  update(
    phase: string,
    completed: number,
    total: number | null,
  ): TaskStageProgress | undefined {
    const index = this.phases.indexOf(phase);
    if (index < 0) throw new Error("Unknown task stage: " + phase);
    if (
      !Number.isFinite(completed) ||
      completed < 0 ||
      (total !== null && (!Number.isFinite(total) || total < completed))
    )
      throw new Error("Invalid measured task progress");
    const stage = index + 1;
    if (
      this.previous &&
      (stage < this.previous.stage ||
        (stage === this.previous.stage && completed < this.previous.completed))
    )
      return;
    const fraction = total === null ? 0 : total === 0 ? 1 : completed / total;
    const overall = ((index + fraction) / this.phases.length) * 100;
    if (this.previous && overall < this.previous.overall) return;
    return (this.previous = {
      phase,
      completed,
      total,
      stage,
      stages: this.phases.length,
      overall,
    });
  }
}
export function latestTaskStageProgress(
  log: readonly string[],
): TaskStageProgress | undefined {
  for (let index = log.length - 1; index >= 0; index--) {
    try {
      const entry = JSON.parse(log[index]!);
      const value = entry.taskProgress ?? entry.casProgress;
      if (
        value &&
        typeof value.phase === "string" &&
        Number.isFinite(value.completed) &&
        value.completed >= 0 &&
        (value.total === null ||
          (Number.isFinite(value.total) && value.total >= value.completed)) &&
        Number.isSafeInteger(value.stage) &&
        value.stage >= 1 &&
        Number.isSafeInteger(value.stages) &&
        value.stages >= value.stage &&
        Number.isFinite(value.overall) &&
        value.overall >= 0 &&
        value.overall <= 100
      )
        return value;
    } catch {
      /* Older and human-readable logs remain valid. */
    }
  }
}
