<template>
  <section
    v-if="jobs.length"
    :aria-label="$t('casDeletions.title')"
    class="border-b border-zinc-700 p-3 space-y-3"
  >
    <h3 class="text-sm font-semibold text-zinc-100">
      {{ $t("casDeletions.title") }}
    </h3>
    <ul class="space-y-3">
      <li
        v-for="job in jobs"
        :key="job.taskId"
        class="rounded-md border border-zinc-700 bg-zinc-900 p-3 text-xs space-y-2"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="font-semibold text-zinc-100 break-words">
              {{ job.libraryName }}
            </div>
            <div
              v-if="job.baseDir"
              class="text-zinc-400 font-mono text-[11px] break-all"
            >
              {{ job.baseDir }}
            </div>
          </div>
          <button
            v-if="job.status !== 'deleting'"
            type="button"
            class="shrink-0 rounded px-2 py-1 text-zinc-300 hover:bg-zinc-800 focus-visible:outline focus-visible:outline-blue-500"
            @click="dismissDeletion(job.taskId)"
          >
            {{ $t("casDeletions.dismiss") }}
          </button>
        </div>
        <p role="status" class="text-zinc-300">{{ labels[job.status] }}</p>
        <div
          v-if="job.status === 'deleting'"
          role="progressbar"
          :aria-label="job.libraryName"
          :aria-valuemin="0"
          :aria-valuemax="100"
          :aria-valuenow="Math.round(job.progress)"
          class="h-1.5 rounded bg-zinc-800 overflow-hidden"
        >
          <div
            class="h-full bg-red-500 transition-all"
            :style="{ width: `${job.progress}%` }"
          />
        </div>
        <div v-if="job.status === 'deleting'" class="text-zinc-400">
          {{ `${job.progress.toFixed(0)}%` }}
        </div>
        <TaskConnectionNotice
          v-if="job.status === 'deleting' && job.taskState"
          :state="job.taskState"
        />
        <p v-if="job.error" class="text-red-300 break-words">{{ job.error }}</p>
        <div class="flex flex-wrap gap-3">
          <NuxtLink
            :to="`/admin/task/${job.taskId}`"
            class="text-blue-300 hover:text-blue-200 underline"
            >{{ $t("casDeletions.viewTask") }}</NuxtLink
          >
        </div>
      </li>
    </ul>
  </section>
</template>
<script setup lang="ts">
const { jobs, dismissDeletion, syncActiveDeletions } = useCasDeletions();
const { t } = useI18n();
const labels = computed(() => ({
  deleting: t("casDeletions.deleting"),
  completed: t("casDeletions.completed"),
  error: t("casDeletions.failed"),
}));
onMounted(() => {
  void syncActiveDeletions();
});
</script>
