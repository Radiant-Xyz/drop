<template>
  <div class="space-y-4">
    <div class="flex flex-row items-center justify-between gap-x-4">
      <div>
        <h3 class="text-sm font-medium leading-6 text-zinc-100">
          Enable update checks
        </h3>
        <p class="mt-1 text-sm leading-6 text-zinc-400">
          Drop will automatically check for updates from your server
        </p>
      </div>
      <Switch
        :model-value="updatesLocked ? false : model.enableUpdates"
        :disabled="updatesLocked"
        @update:model-value="
          (v: boolean) => {
            if (!updatesLocked) model.enableUpdates = v;
          }
        "
        :class="[
          !updatesLocked && model.enableUpdates ? 'bg-blue-600' : 'bg-zinc-700',
          updatesLocked
            ? 'cursor-not-allowed opacity-50'
            : 'cursor-pointer',
          'relative inline-flex h-6 w-11 flex-shrink-0 rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out',
        ]"
      >
        <span
          :class="[
            !updatesLocked && model.enableUpdates
              ? 'translate-x-5'
              : 'translate-x-0',
            'pointer-events-none relative inline-block h-5 w-5 transform rounded-full bg-white shadow ring-0 transition duration-200 ease-in-out',
          ]"
        />
      </Switch>
    </div>

    <p
      v-if="props.updatesLockedReason"
      class="rounded-md bg-zinc-800/70 px-3 py-2 text-xs leading-5 text-zinc-300 ring-1 ring-inset ring-zinc-700"
    >
      {{ props.updatesLockedReason }}
    </p>
  </div>
</template>

<script setup lang="ts">
import { Switch } from "@headlessui/vue";
import type { GameVersion } from "~/types";

const props = defineProps<{
  updatesLockedReason?: string;
}>();

const updatesLocked = computed(() => Boolean(props.updatesLockedReason));

const model = defineModel<GameVersion["userConfiguration"]>({ required: true });
</script>
