<template>
  <div v-if="detail && !task.success" class="space-y-2">
    <div
      class="flex flex-wrap justify-between gap-2 text-sm text-zinc-300"
      role="status"
      aria-live="polite"
    >
      <span>{{ labels[detail.phase] ?? detail.phase }}</span>
      <span v-if="detail.total !== null">{{
        $t("casMaintenance.countOfTotal", {
          done: $n(detail.completed),
          total: $n(detail.total),
        })
      }}</span>
      <span v-else>{{
        $t("casMaintenance.countProcessed", { count: $n(detail.completed) })
      }}</span>
    </div>
    <div v-if="detail.stage && detail.stages" class="text-xs text-zinc-400">
      {{
        $t("casMaintenance.stageOf", {
          stage: detail.stage,
          stages: detail.stages,
        })
      }}
    </div>
    <div class="text-xs text-zinc-400">
      {{ $t("casMaintenance.overallProgress") }}
    </div>
    <ProgressBar :percentage="task.progress" />
  </div>
  <div
    v-else-if="active && task.progress === 0"
    class="flex items-center gap-2 text-sm text-zinc-400"
    role="status"
  >
    <span
      aria-hidden="true"
      class="h-2 w-2 rounded-full bg-blue-400 animate-pulse"
    />{{ $t("casMaintenance.unmeasured") }}
  </div>
  <ProgressBar v-else :percentage="task.progress" />
</template>
<script setup lang="ts">
import { latestCasMaintenanceProgress } from "~/utils/cas-maintenance-progress";
import { latestTaskStageProgress } from "~/utils/task-progress";
import type { TaskMessage } from "~/server/internal/tasks";
const props = defineProps<{ task: TaskMessage; active: boolean }>();
const detail = computed(
  () =>
    latestTaskStageProgress(props.task.log) ??
    latestCasMaintenanceProgress(props.task.log),
);
const { t } = useI18n();
const labels = computed<Record<string, string>>(() => ({
  "gc.scan_recipes": t("casMaintenance.scanRecipes"),
  "gc.read_recipes": t("casMaintenance.readRecipes"),
  "gc.index_trees": t("casMaintenance.indexTrees"),
  "gc.mark_trees": t("casMaintenance.markTrees"),
  "gc.scan_recipe_sweep": t("casMaintenance.scanRecipeSweep"),
  "gc.sweep_recipes": t("casMaintenance.sweepRecipes"),
  "gc.scan_objects": t("casMaintenance.scanObjects"),
  "gc.sweep_objects": t("casMaintenance.sweepObjects"),
  "gc.clean_temporary": t("casMaintenance.cleanTemporary"),
  "gc.complete": t("casMaintenance.gcComplete"),
  "verify.trees": t("casMaintenance.verifyTrees"),
  "verify.scan_recipes": t("casMaintenance.verifyScanRecipes"),
  "verify.recipes": t("casMaintenance.verifyRecipes"),
  "verify.chains": t("casMaintenance.verifyChains"),
  "verify.scan_objects": t("casMaintenance.verifyScanObjects"),
  "verify.objects": t("casMaintenance.verifyObjects"),
  "verify.deep_deltas": t("casMaintenance.verifyDeltas"),
  "repack.scan_recipes": t("casMaintenance.repackScanRecipes"),
  "repack.read_recipes": t("casMaintenance.repackReadRecipes"),
  "repack.index_trees": t("casMaintenance.repackIndexTrees"),
  "repack.flatten": t("casMaintenance.repackFlatten"),
  "repack.redelta": t("casMaintenance.repackRedelta"),
  "ingest.files": t("casMaintenance.ingestFiles"),
  "ingest.references": t("casMaintenance.ingestReferences"),
  "ingest.cleanup": t("casMaintenance.ingestCleanup"),
  "stats.refs": t("casMaintenance.statsRefs"),
  "stats.objects": t("casMaintenance.statsObjects"),
  "stats.recipes": t("casMaintenance.statsRecipes"),
  "stats.save": t("casMaintenance.statsSave"),
  "stats.invalidate": t("casMaintenance.statsInvalidate"),
}));
</script>
