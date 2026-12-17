<template>
    <div class="relative z-50" @close="emit('event', 'close')">
        <div
          class="fixed inset-0 bg-zinc-950/75"
        />

      <div class="fixed inset-0 z-10 w-screen overflow-y-auto">
        <div
          class="flex min-h-full items-start justify-center p-4 text-center sm:items-center sm:p-0"
        >
            <div
              class="relative w-full max-w-lg transform rounded-lg bg-zinc-900 text-left shadow-xl transition-all sm:my-8"
            >
              <div class="px-4 pb-4 pt-5 space-y-4 sm:p-6 sm:pb-4">
                <div class="sm:flex sm:items-start">
                  <div class="mt-3 w-full min-w-0 flex-1 text-center sm:mt-0 sm:text-left">
                    <h3
                      class="text-base font-semibold text-zinc-100 break-words [overflow-wrap:anywhere]"
                      >{{ props.data.title }}
                  </h3>
                    <div class="mt-2">
                      <p class="text-sm text-zinc-400 break-words [overflow-wrap:anywhere]">
                        {{ props.data.description }}
                      </p>
                      <div
                        v-if="props.data.items && props.data.items.length > 0"
                        class="mt-3 max-h-48 overflow-y-auto rounded-md bg-zinc-950/60 p-2.5 text-left ring-1 ring-inset ring-zinc-800"
                      >
                        <ul class="space-y-1 text-xs font-mono text-zinc-200 select-text">
                          <li
                            v-for="(item, idx) in props.data.items"
                            :key="`${idx}:${item}`"
                            class="flex items-start gap-2 break-words [overflow-wrap:anywhere]"
                          >
                            <span class="text-zinc-500 select-none">•</span>
                            <span>{{ item }}</span>
                          </li>
                        </ul>
                      </div>
                      <div
                        v-if="detailValue"
                        class="mt-3 rounded-md bg-zinc-950/40 px-2.5 py-2 text-left ring-1 ring-inset ring-zinc-800/80"
                      >
                        <div
                          v-if="detailLabel"
                          class="text-[11px] font-medium uppercase tracking-wide text-zinc-500"
                        >
                          {{ detailLabel }}
                        </div>
                        <div
                          class="mt-0.5 text-xs font-mono text-zinc-300 select-text break-words [overflow-wrap:anywhere]"
                        >
                          {{ detailValue }}
                        </div>
                      </div>
                      <p
                        v-if="props.data.footerNote"
                        class="mt-3 text-xs text-zinc-400 break-words [overflow-wrap:anywhere]"
                      >
                        {{ props.data.footerNote }}
                      </p>
                    </div>
                  </div>
                </div>
              </div>
              <div
                class="rounded-b-lg bg-zinc-800 px-4 py-3 sm:flex sm:gap-x-2 sm:flex-row-reverse sm:px-6"
              >
                <LoadingButton
                  :loading="props.loading"
                  @click="emit('event', 'close')"
                  type="submit"
                  class="w-full sm:w-fit"
                >
                  {{ props.data.buttonText ?? "Close" }}
                </LoadingButton>
              </div>
            </div>
        </div>
      </div>
    </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import {
  Dialog,
  DialogTitle,
  TransitionChild,
  TransitionRoot,
} from "@headlessui/vue";
import type {
  ModalDatas,
  ModalEvents,
  ModalType,
} from "../composables/modal-stack";

const props = defineProps<{
  zHeight: number;
  loading: boolean;
  data: ModalDatas[ModalType.Notification];
}>();
const emit = defineEmits<{
  (e: "event", v: ModalEvents[ModalType.Notification]): void;
}>();

const detailLabel = computed(() => {
  const detail = props.data.detail;
  return typeof detail === "object" && detail !== null ? detail.label : undefined;
});

const detailValue = computed(() => {
  const detail = props.data.detail;
  if (!detail) return undefined;
  return typeof detail === "string" ? detail : detail.value;
});
</script>
