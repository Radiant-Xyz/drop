<template>
  <div class="space-y-4">
    <div class="rounded-md border border-zinc-700 p-4">
      <h3 class="text-sm font-semibold text-zinc-100">
        {{ $t("casMaintenance.optimizeLibrary") }}
      </h3>
      <p class="mt-1 text-sm text-zinc-400">
        {{ $t("casMaintenance.libraryOptimizeHelp") }}
      </p>
      <LoadingButton
        type="button"
        class="mt-3"
        :loading="false"
        :disabled="busy || running || disabled"
        @click="confirming = 'repack'"
        >{{ $t("casMaintenance.optimizeLibrary") }}</LoadingButton
      >
    </div>
    <div class="rounded-md border border-zinc-700 p-4">
      <h3 class="text-sm font-semibold text-zinc-100">
        {{ $t("casMaintenance.cleanupLibrary") }}
      </h3>
      <p class="mt-1 text-sm text-zinc-400">
        {{ $t("casMaintenance.libraryCleanupHelp") }}
      </p>
      <LoadingButton
        type="button"
        class="mt-3"
        :loading="false"
        :disabled="busy || running || disabled"
        @click="confirming = 'gc'"
        >{{ $t("casMaintenance.cleanupLibrary") }}</LoadingButton
      >
    </div>
    <div v-if="confirming" class="rounded-md bg-zinc-800 p-4 space-y-3">
      <h3 class="text-sm font-semibold text-zinc-100">
        {{
          confirming === "gc"
            ? $t("casMaintenance.confirmLibraryCleanup")
            : $t("casMaintenance.confirmLibraryOptimize")
        }}
      </h3>
      <p class="text-sm text-zinc-300">
        {{
          confirming === "gc"
            ? $t("casMaintenance.libraryCleanupConfirm")
            : $t("casMaintenance.libraryOptimizeConfirm")
        }}
      </p>
      <div class="flex flex-wrap gap-2">
        <LoadingButton
          v-if="confirming === 'repack'"
          type="button"
          :loading="busy"
          :disabled="busy || running"
          @click="startMaintenance"
          >{{ $t("casMaintenance.startLibraryOptimize") }}</LoadingButton
        >
        <button
          v-else
          type="button"
          class="rounded-md bg-red-600 px-3 py-2 text-sm font-semibold text-white hover:bg-red-500 disabled:opacity-50"
          :disabled="busy || running"
          @click="startMaintenance"
        >
          {{ $t("casMaintenance.startLibraryCleanup") }}
        </button>
        <button
          type="button"
          class="rounded-md bg-zinc-700 px-3 py-2 text-sm font-semibold text-zinc-100 hover:bg-zinc-600 disabled:opacity-50"
          :disabled="busy"
          @click="confirming = undefined"
        >
          {{ $t("cancel") }}
        </button>
      </div>
    </div>
    <p v-if="error" role="alert" class="text-sm text-red-300">{{ error }}</p>
    <div v-if="taskId" class="space-y-2">
      <NuxtLink
        v-if="monitor?.state.value !== 'unavailable'"
        :to="`/admin/task/${taskId}`"
        class="text-sm text-blue-400 hover:text-blue-300"
        >{{ $t("casMaintenance.viewMaintenanceTask") }}</NuxtLink
      >
      <TaskConnectionNotice
        v-if="monitor"
        :state="monitor.state.value"
        :message="monitor.message.value"
      />
      <TaskProgress v-if="task" :task="task" :active="running" />
    </div>
  </div>
</template>
<script setup lang="ts">
import { resolveUnavailableTaskAction } from "~/utils/cas-task-refresh";

const props = defineProps<{
  library: { id: string; name: string };
  disabled?: boolean;
}>();
const confirming = ref<"gc" | "repack">(),
  busy = ref(false),
  error = ref<string>(),
  taskId = ref<string>();
const monitor = shallowRef<ReturnType<typeof useTaskMonitor>>();
const task = computed(() => monitor.value?.task.value);
const running = computed(
  () =>
    !!taskId.value &&
    (monitor.value?.state.value === "loading" ||
      (!!task.value && !task.value.success && !task.value.error)),
);
const key = () => `drop.cas.library-maintenance.${props.library.id}`;
const legacyKey = () => `drop.cas.library-cleanup.${props.library.id}`;
let mounted = false;
let restoredFromStorage = false;
let hadLiveTask = false;
function clearStoredTask() {
  try {
    sessionStorage.removeItem(key());
    sessionStorage.removeItem(legacyKey());
  } catch {
    /* Storage may be disabled. */
  }
}
watch(
  () => monitor.value?.task.value,
  (value) => {
    if (value) hadLiveTask = true;
  },
);
watch(
  () => monitor.value?.state.value,
  (state) => {
    if (state !== "unavailable") return;
    clearStoredTask();
    monitor.value?.stop();
    if (
      resolveUnavailableTaskAction({
        restoredFromStorage,
        hadLiveTask,
      }) === "dismiss"
    ) {
      restoredFromStorage = false;
      hadLiveTask = false;
      taskId.value = undefined;
      monitor.value = undefined;
    }
  },
);
function attach(id: string, options?: { restored?: boolean }) {
  monitor.value?.stop();
  restoredFromStorage = options?.restored ?? false;
  hadLiveTask = false;
  taskId.value = id;
  monitor.value = useTaskMonitor(id);
}
onMounted(() => {
  mounted = true;
  try {
    const id =
      sessionStorage.getItem(key()) ?? sessionStorage.getItem(legacyKey());
    if (id && /^[0-9a-f-]{36}$/i.test(id)) attach(id, { restored: true });
  } catch {
    /* Storage may be disabled. */
  }
});
onBeforeUnmount(() => {
  mounted = false;
  monitor.value?.stop();
});
async function startMaintenance() {
  const operation = confirming.value;
  if (!operation) return;
  busy.value = true;
  error.value = undefined;
  try {
    const result = await $fetch<{ taskId: string }>(
      `/api/v1/cas/admin/libraries/${encodeURIComponent(props.library.id)}/${operation}`,
      { method: "POST" },
    );
    try {
      sessionStorage.setItem(key(), result.taskId);
    } catch {
      /* Storage may be disabled. */
    }
    if (mounted) attach(result.taskId);
    confirming.value = undefined;
  } catch (cause) {
    error.value = String(cause);
  } finally {
    busy.value = false;
  }
}
</script>
