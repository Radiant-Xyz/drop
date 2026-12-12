<template>
  <section
    v-if="jobs.length"
    :aria-label="$t('casUploads.title')"
    class="border-b border-zinc-700 p-3 space-y-3"
  >
    <h3 class="text-sm font-semibold text-zinc-100">
      {{ $t("casUploads.title") }}
    </h3>
    <ul class="space-y-3">
      <li
        v-for="job in jobs"
        :key="job.id"
        class="rounded-md border border-zinc-700 bg-zinc-900 p-3 text-xs space-y-2"
      >
        <div class="flex items-start justify-between gap-2">
          <div class="min-w-0">
            <div class="font-semibold text-zinc-100 break-words">
              {{ job.filename }}
            </div>
            <div class="text-zinc-400 break-words">{{ job.gameName }}</div>
            <div v-if="job.parts.length > 1" class="text-zinc-400">
              {{ $t("casUploads.parts", { count: job.parts.length }) }}
            </div>
          </div>
          <button
            v-if="job.status === 'uploading' || job.status === 'queued'"
            type="button"
            class="shrink-0 rounded px-2 py-1 text-red-300 hover:bg-zinc-800 focus-visible:outline focus-visible:outline-blue-500"
            @click="cancelUpload(job.id)"
          >
            {{ $t("casUploads.cancel") }}
          </button>
          <button
            v-else-if="job.status !== 'ingesting'"
            type="button"
            class="shrink-0 rounded px-2 py-1 text-zinc-300 hover:bg-zinc-800 focus-visible:outline focus-visible:outline-blue-500"
            @click="dismissUpload(job.id)"
          >
            {{ $t("casUploads.dismiss") }}
          </button>
        </div>
        <p v-if="job.track" class="text-zinc-400">
          {{
            $t("casUploads.trackSummary", {
              track: job.track,
              effect: job.advanceTrackHead
                ? $t("casUploads.promotesHead")
                : $t("casUploads.membershipOnly"),
            })
          }}
        </p>
        <p v-if="job.tags.length" class="text-zinc-400 break-words">
          {{ $t("casUploads.tagsSummary", { tags: job.tags.join(", ") }) }}
        </p>
        <p role="status" class="text-zinc-300">{{ labels[job.status] }}</p>
        <div
          v-if="job.status === 'uploading' || job.status === 'ingesting'"
          role="progressbar"
          :aria-label="job.filename"
          :aria-valuemin="0"
          :aria-valuemax="100"
          :aria-valuenow="
            Math.round(
              job.status === 'uploading'
                ? job.progress
                : (job.ingestProgress ?? 0),
            )
          "
          class="h-1.5 rounded bg-zinc-800 overflow-hidden"
        >
          <div
            class="h-full bg-blue-500 transition-all"
            :style="{
              width: `${job.status === 'uploading' ? job.progress : (job.ingestProgress ?? 0)}%`,
            }"
          />
        </div>
        <div v-if="job.status === 'uploading'" class="text-zinc-400">
          {{ `${job.progress.toFixed(1)}%` }}
        </div>
        <TaskConnectionNotice
          v-if="job.status === 'ingesting' && job.taskState"
          :state="job.taskState"
        />
        <p v-if="job.error" class="text-red-300 break-words">{{ job.error }}</p>
        <div class="flex flex-wrap gap-3">
          <NuxtLink
            :to="`/admin/library/${job.gameId}`"
            class="text-blue-300 hover:text-blue-200 underline"
            >{{ $t("casUploads.openGame") }}</NuxtLink
          >
          <NuxtLink
            v-if="job.taskId"
            :to="`/admin/task/${job.taskId}`"
            class="text-blue-300 hover:text-blue-200 underline"
            >{{ $t("casUploads.viewTask") }}</NuxtLink
          >
        </div>
      </li>
    </ul>
  </section>
</template>
<script setup lang="ts">
const { jobs, cancelUpload, dismissUpload } = useCasUploads();
const { t } = useI18n();
const labels = computed(() => ({
  queued: t("casUploads.queued"),
  uploading: t("casUploads.uploading"),
  ingesting: t("casUploads.ingesting"),
  completed: t("casUploads.completed"),
  error: t("casUploads.failed"),
  cancelled: t("casUploads.cancelled"),
}));
</script>
