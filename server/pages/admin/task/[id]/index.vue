<template>
  <div>
    <NuxtLink
      to="/admin/task"
      class="mb-2 transition text-sm/6 font-semibold text-zinc-400 hover:text-zinc-100 inline-flex gap-x-2 items-center duration-200 hover:scale-105"
    >
      <i18n-t keypath="tasks.admin.back" tag="span" scope="global">
        <template #arrow>
          <span aria-hidden="true">{{ $t("chars.arrowBack") }}</span>
        </template>
      </i18n-t>
    </NuxtLink>

    <TaskConnectionNotice :state="state" :message="message" class="mb-4" />
    <div v-if="task" class="flex flex-col w-full gap-y-4">
      <h1
        class="inline-flex items-center gap-x-3 text-3xl text-zinc-100 font-bold font-display"
      >
        <div>
          <CheckCircleIcon v-if="task.success" class="size-8 text-green-600" />
          <XMarkIcon v-else-if="task.error" class="size-8 text-red-600" />
          <div
            v-else
            class="size-4 rounded-full"
            :class="
              state === 'ready' ? 'bg-blue-600 animate-pulse' : 'bg-zinc-500'
            "
          />
        </div>
        {{ task.name }}
      </h1>
      <div
        v-if="task.error"
        class="rounded-md bg-red-500/15 p-4 outline outline-red-500/25"
      >
        <div class="flex">
          <div class="shrink-0">
            <XCircleIcon class="size-5 text-red-400" aria-hidden="true" />
          </div>
          <div class="ml-3">
            <h3 class="text-sm font-medium text-red-200">
              {{ task.error.title }}
            </h3>
            <div class="mt-2 text-sm text-red-200/80">
              {{ task.error.description }}
            </div>
          </div>
        </div>
      </div>
      <ul class="flex flex-row flex-wrap items-center h-12 gap-x-3">
        <li
          v-for="[name, link] in task.actions.map((v) => v.split(':'))"
          :key="link"
        >
          <NuxtLink :href="link">
            <LoadingButton :loading="false"> {{ name }} </LoadingButton>
          </NuxtLink>
        </li>
        <li
          v-if="task.actions.length == 0"
          class="text-md uppercase font-display font-bold text-zinc-700"
        >
          {{ $t("tasks.admin.noActions") }}
        </li>
      </ul>

      <div
        class="bg-zinc-950 p-2 rounded-md h-[70vh] flex flex-col flex-col-reverse overflow-y-scroll gap-y-1"
      >
        <LogLine
          v-for="(_, idx) in task.log"
          :key="idx"
          :log="parseTaskLog(task.log.at(-(idx + 1)))"
        />
      </div>
      <TaskProgress
        :task="task"
        :active="state === 'ready' && !task.success && !task.error"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { CheckCircleIcon } from "@heroicons/vue/24/solid";
import { XMarkIcon, XCircleIcon } from "@heroicons/vue/24/outline";

const route = useRoute();
const taskId = route.params.id.toString();

const { task, state, message } = useTaskMonitor(taskId);

definePageMeta({
  layout: "admin",
});

useHead({
  title: "Task",
});
</script>
