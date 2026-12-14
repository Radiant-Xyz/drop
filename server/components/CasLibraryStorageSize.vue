<template>
  <div class="flex items-center gap-2" :aria-busy="pending">
    <span v-if="usage">{{ formatBytes(usage.allocatedBytes) }}</span>
    <span v-else aria-hidden="true">{{ $t("casStorage.noMeasurement") }}</span>
    <span
      v-if="pending"
      role="status"
      class="inline-block h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-zinc-500 border-t-zinc-200"
      ><span class="sr-only"
        >{{ $t("casStorage.measuring") }} {{ library.name }}</span
      ></span
    >
    <button
      v-if="failed"
      type="button"
      class="text-blue-400 hover:text-blue-300"
      @click="load"
    >
      {{ $t("casStorage.retry") }}
      <span class="sr-only">{{ $t("chars.srComma", [library.name]) }}</span>
    </button>
  </div>
  <div v-if="failed" role="status" class="text-xs text-red-300">
    {{ $t("casStorage.failed") }}
  </div>
</template>
<script setup lang="ts">
import { formatBytes } from "~/server/internal/utils/files";
import {
  libraryDiskUsageResult,
  type LibraryDiskUsageResult,
} from "~/utils/library-disk-usage";
const props = defineProps<{
  library: { id: string; name: string; backend: string; options: unknown };
}>();
const monitor = shallowRef<ReturnType<typeof useTaskMonitor>>();
const usage = shallowRef<LibraryDiskUsageResult>();
const pending = ref(true),
  failed = ref(false);
let mounted = false,
  generation = 0;
let controller: AbortController | undefined;
async function load() {
  if (!mounted) return;
  const request = ++generation;
  controller?.abort();
  controller = new AbortController();
  monitor.value?.stop();
  monitor.value = undefined;
  pending.value = true;
  failed.value = false;
  try {
    const result = await $fetch(
      `/api/v1/cas/admin/libraries/${encodeURIComponent(props.library.id)}/storage`,
      {
        method: "POST",
        signal: controller.signal,
      },
    );
    if (!mounted || request !== generation) return;
    usage.value = result.usage ?? undefined;
    if (result.taskId) monitor.value = useTaskMonitor(result.taskId);
    else pending.value = false;
  } catch {
    if (!mounted || request !== generation) return;
    pending.value = false;
    failed.value = true;
  }
}
watch(
  () => monitor.value?.task.value,
  (task) => {
    if (!task) return;
    if (task.error) {
      pending.value = false;
      failed.value = true;
    } else if (task.success) {
      const result = libraryDiskUsageResult(task.log);
      if (result) usage.value = result;
      failed.value = !result;
      pending.value = false;
    }
  },
);
watch(
  () => monitor.value?.state.value,
  (state) => {
    // A server restart may lose an in-flight task before persistence. Recalculate
    // after authoritative task recovery says it no longer exists.
    if (state === "unavailable") void load();
    else if (state === "unauthenticated") {
      failed.value = true;
      pending.value = false;
    }
  },
);
watch(useTaskConnectionState(), (state) => {
  if (state === "connected" && failed.value) void load();
});
watch(
  () => [
    props.library.id,
    props.library.backend,
    JSON.stringify(props.library.options),
  ],
  () => {
    usage.value = undefined;
    void load();
  },
);
onMounted(() => {
  mounted = true;
  void load();
});
onBeforeUnmount(() => {
  mounted = false;
  generation++;
  controller?.abort();
  monitor.value?.stop();
});
</script>
