<template>
  <div
    v-if="state !== 'ready'"
    role="status"
    class="rounded-md border border-zinc-700 bg-zinc-900/60 px-3 py-2 text-sm text-zinc-300"
  >
    {{ message || descriptions[state] }}
  </div>
</template>

<script setup lang="ts">
import type { TaskSyncState } from "~/utils/task-subscriptions";
defineProps<{ state: TaskSyncState; message?: string | undefined }>();
const { descriptions } = useTaskStatusText();
</script>
