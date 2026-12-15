<template>
  <div
    v-if="jobs.length > 0"
    class="fixed bottom-4 right-4 z-50 w-96 max-w-[calc(100vw-2rem)] space-y-2"
  >
    <div
      v-for="job in jobs"
      :key="job.id"
      class="rounded-lg border bg-zinc-950/95 backdrop-blur-md shadow-2xl p-3.5 text-xs space-y-2"
      :class="
        job.status === 'error'
          ? 'border-red-700/80'
          : job.status === 'ingesting'
            ? 'border-emerald-700/80'
            : 'border-blue-700/80'
      "
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <div class="font-semibold text-zinc-100 truncate">
            {{ job.filename }}
          </div>
          <div class="text-zinc-400 truncate">
            {{ job.gameName }} &middot;
            <template v-if="job.status === 'uploading'">
              Uploading {{ job.progress.toFixed(1) }}%
            </template>
            <template v-else-if="job.status === 'ingesting'">
              Upload complete — ingesting on server
            </template>
            <template v-else-if="job.status === 'cancelled'">
              Upload cancelled
            </template>
            <template v-else> Upload failed </template>
          </div>
        </div>
        <button
          v-if="job.status === 'uploading'"
          type="button"
          class="shrink-0 rounded bg-red-800/80 px-2 py-0.5 font-semibold text-red-100 hover:bg-red-700"
          @click="cancelUpload(job.id)"
        >
          Cancel
        </button>
        <button
          v-else
          type="button"
          class="shrink-0 rounded bg-zinc-800 px-2 py-0.5 text-zinc-300 hover:bg-zinc-700"
          @click="dismissUpload(job.id)"
        >
          Dismiss
        </button>
      </div>

      <div
        v-if="job.status === 'uploading'"
        class="w-full h-1.5 rounded bg-zinc-800 overflow-hidden"
      >
        <div
          class="h-full bg-blue-500 transition-all"
          :style="{ width: `${job.progress}%` }"
        />
      </div>

      <div v-if="job.error" class="text-red-300 break-words">
        {{ job.error }}
      </div>

      <div class="flex items-center justify-end gap-2 pt-0.5">
        <NuxtLink
          :to="`/admin/library/${job.gameId}`"
          class="text-zinc-300 hover:text-white underline"
        >
          Open Game
        </NuxtLink>
        <NuxtLink
          v-if="job.taskId"
          :to="`/admin/task/${job.taskId}`"
          class="rounded bg-blue-600 px-2 py-0.5 font-semibold text-white hover:bg-blue-500"
        >
          View Task &rarr;
        </NuxtLink>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
const { jobs, cancelUpload, dismissUpload } = useCasUploads();
</script>
