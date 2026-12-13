import { TaskProgressPlan } from "./task-progress.ts";
export const casMaintenancePhases = [
  "gc.scan_recipes",
  "gc.read_recipes",
  "gc.index_trees",
  "gc.mark_trees",
  "gc.scan_recipe_sweep",
  "gc.sweep_recipes",
  "gc.scan_objects",
  "gc.sweep_objects",
  "gc.clean_temporary",
  "gc.complete",
  "stats.refs",
  "stats.objects",
  "stats.recipes",
  "stats.save",
  "stats.invalidate",
  "verify.trees",
  "verify.scan_recipes",
  "verify.recipes",
  "verify.chains",
  "verify.scan_objects",
  "verify.objects",
  "verify.deep_deltas",
  "repack.scan_recipes",
  "repack.read_recipes",
  "repack.index_trees",
  "repack.flatten",
  "repack.redelta",
  "ingest.files",
  "ingest.references",
  "ingest.cleanup",
] as const;
export const statsProgressStages = [
  "stats.refs",
  "stats.recipes",
  "stats.objects",
  "stats.save",
] as const;
export const gcProgressStages = casMaintenancePhases
  .filter((phase) => phase.startsWith("gc.") && phase !== "gc.complete")
  .concat([...statsProgressStages]);
export const libraryGcProgressStages = [
  ...gcProgressStages.filter((phase) => phase.startsWith("gc.")),
  "stats.invalidate",
] as const;
export const verifyProgressStages = [
  "verify.trees",
  "verify.scan_recipes",
  "verify.recipes",
  "verify.chains",
  "verify.scan_objects",
  "verify.objects",
] as const;
export const deepVerifyProgressStages = [
  ...verifyProgressStages,
  "verify.deep_deltas",
] as const;
export const snapshotVerifyProgressStages = [
  "verify.trees",
  "verify.recipes",
  "verify.chains",
  "verify.objects",
] as const;
export const deepSnapshotVerifyProgressStages = [
  ...snapshotVerifyProgressStages,
  "verify.deep_deltas",
] as const;
export const repackProgressStages = [
  "repack.scan_recipes",
  "repack.read_recipes",
  "repack.index_trees",
  "repack.flatten",
  "repack.redelta",
  ...gcProgressStages.filter((phase) => phase.startsWith("gc.")),
  ...statsProgressStages,
] as const;
export const snapshotRepackProgressStages = [
  "repack.scan_recipes",
  "repack.read_recipes",
  "repack.index_trees",
  "repack.flatten",
  "repack.redelta",
  ...statsProgressStages,
] as const;
export const libraryRepackProgressStages = [
  ...snapshotRepackProgressStages.filter((phase) =>
    phase.startsWith("repack."),
  ),
  "stats.invalidate",
] as const;
export const ingestProgressStages = [
  "ingest.files",
  "ingest.references",
  ...statsProgressStages,
  "ingest.cleanup",
] as const;
export type CasMaintenanceProgress = {
  phase: (typeof casMaintenancePhases)[number];
  completed: number;
  total: number | null;
  stage?: number;
  stages?: number;
  overall?: number;
};
export function parseCasMaintenanceProgress(
  value: unknown,
): CasMaintenanceProgress | undefined {
  if (!value || typeof value !== "object") return;
  const item = value as CasMaintenanceProgress;
  if (
    !casMaintenancePhases.includes(item.phase) ||
    !Number.isSafeInteger(item.completed) ||
    item.completed < 0
  )
    return;
  if (
    item.total !== null &&
    (!Number.isSafeInteger(item.total) || item.total < item.completed)
  )
    return;
  const result: CasMaintenanceProgress = {
    phase: item.phase,
    completed: item.completed,
    total: item.total,
  };
  if (
    item.overall !== undefined ||
    item.stage !== undefined ||
    item.stages !== undefined
  ) {
    if (
      !Number.isFinite(item.overall) ||
      item.overall! < 0 ||
      item.overall! > 100 ||
      !Number.isSafeInteger(item.stage) ||
      item.stage! < 1 ||
      !Number.isSafeInteger(item.stages) ||
      item.stages! < item.stage!
    )
      return;
    Object.assign(result, {
      stage: item.stage,
      stages: item.stages,
      overall: item.overall,
    });
  }
  return result;
}
export function parseCasMaintenanceLine(line: string) {
  if (!line.startsWith("CAS_PROGRESS ")) return;
  try {
    return parseCasMaintenanceProgress(JSON.parse(line.slice(13)));
  } catch {
    return;
  }
}
export function latestCasMaintenanceProgress(log: readonly string[]) {
  for (let i = log.length - 1; i >= 0; i--) {
    try {
      const result = parseCasMaintenanceProgress(
        JSON.parse(log[i]!).casProgress,
      );
      if (result) return result;
    } catch {
      /* Other task log formats remain supported. */
    }
  }
}
/** Rate-limit updates, not the underlying measurement; phase boundaries always pass through. */
export function casMaintenanceReporter(
  publish: (update: CasMaintenanceProgress) => void,
  now = () => performance.now(),
  stages: readonly string[] = gcProgressStages,
) {
  const plan = new TaskProgressPlan(stages);
  let previous: CasMaintenanceProgress | undefined;
  let measured: CasMaintenanceProgress | undefined;
  let lastTime = -Infinity;
  return (update: CasMaintenanceProgress) => {
    const phase =
      update.phase === "gc.complete" ? "gc.clean_temporary" : update.phase;
    // gc.complete closes the last GC stage; it must not reset that stage's measured counter.
    const result =
      update.phase === "gc.complete"
        ? plan.update(
            phase,
            measured?.phase === phase ? measured.completed : 0,
            measured?.phase === phase ? measured.completed : 0,
          )
        : plan.update(phase, update.completed, update.total);
    if (!result) return;
    if (update.phase !== "gc.complete") measured = { ...update };
    const time = now();
    const changedPhase = previous?.phase !== update.phase;
    const finished = update.total !== null && update.completed === update.total;
    if (
      !changedPhase &&
      previous?.completed === update.completed &&
      previous?.total === update.total
    )
      return;
    if (!changedPhase && !finished && time - lastTime < 500) return;
    previous = { ...update };
    lastTime = time;
    publish({
      ...update,
      stage: result.stage,
      stages: result.stages,
      overall: result.overall,
    });
  };
}
