<template>
  <ModalTemplate
    :model-value="open"
    @update:model-value="
      (value) => {
        if (!loading) open = !!value;
      }
    "
  >
    <template #default>
      <div class="space-y-4">
        <div class="flex items-start gap-3">
          <div
            class="flex size-10 shrink-0 items-center justify-center rounded-full bg-red-600/15"
          >
            <ExclamationTriangleIcon
              class="size-5 text-red-400"
              aria-hidden="true"
            />
          </div>
          <div class="min-w-0 flex-1">
            <DialogTitle
              as="h3"
              class="text-lg font-medium leading-6 text-white"
            >
              {{ title }}
            </DialogTitle>
            <div class="mt-2 space-y-2 text-sm text-zinc-300">
              <slot />
            </div>
          </div>
        </div>

        <div class="space-y-1.5">
          <label
            :for="inputId"
            class="block text-sm font-medium leading-6 text-zinc-200"
          >
            <i18n-t keypath="common.typeToConfirm" tag="span" scope="global">
              <template #name>
                <code
                  class="rounded bg-zinc-800 px-1.5 py-0.5 text-xs font-mono text-zinc-100"
                  >{{ expectedText }}</code
                >
              </template>
            </i18n-t>
          </label>
          <input
            :id="inputId"
            v-model="typedInput"
            type="text"
            autocomplete="off"
            :disabled="loading"
            :placeholder="expectedText"
            class="block w-full rounded-md border-0 bg-zinc-950 py-1.5 px-3 text-sm leading-6 text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-800 placeholder:text-zinc-500 focus:ring-2 focus:ring-inset focus:ring-red-500 disabled:opacity-50"
            @keyup.enter="submitConfirm"
          />
        </div>

        <div v-if="error" class="rounded-md bg-red-600/10 p-3">
          <div class="flex items-start gap-2.5">
            <XCircleIcon
              class="h-5 w-5 shrink-0 text-red-500"
              aria-hidden="true"
            />
            <p class="text-sm font-medium text-red-400">
              {{ error }}
            </p>
          </div>
        </div>
      </div>
    </template>

    <template #buttons>
      <LoadingButton
        type="button"
        :style="'none'"
        :loading="loading"
        :disabled="isActionDisabled"
        class="inline-flex min-h-9 w-full items-center justify-center rounded-md bg-red-600 px-3 py-1.5 text-sm font-semibold leading-6 text-white shadow-sm hover:bg-red-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-600 disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:bg-red-600 sm:w-auto"
        @click="submitConfirm"
      >
        {{ confirmLabel }}
      </LoadingButton>
      <button
        type="button"
        :disabled="loading"
        class="mt-3 inline-flex w-full justify-center rounded-md bg-zinc-700 px-3 py-2 text-sm font-semibold text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-600 hover:bg-zinc-600 disabled:opacity-50 sm:mt-0 sm:w-auto"
        @click="cancel"
      >
        {{ $t("cancel") }}
      </button>
    </template>
  </ModalTemplate>
</template>

<script setup lang="ts">
import { DialogTitle } from "@headlessui/vue";
import { XCircleIcon } from "@heroicons/vue/20/solid";
import { ExclamationTriangleIcon } from "@heroicons/vue/24/outline";
import { matchesTypedConfirmation } from "~/utils/confirm-typed-match";

const open = defineModel<boolean>({ default: false });

const props = withDefaults(
  defineProps<{
    title: string;
    expectedText: string;
    confirmLabel: string;
    loading?: boolean;
    confirmDisabled?: boolean;
    error?: string;
  }>(),
  {
    loading: false,
    confirmDisabled: false,
    error: undefined,
  },
);

const emit = defineEmits<{
  confirm: [];
}>();

const inputId = useId();
const typedInput = ref("");

const isConfirmed = computed(() =>
  matchesTypedConfirmation(typedInput.value, props.expectedText),
);

const isActionDisabled = computed(
  () => props.loading || props.confirmDisabled || !isConfirmed.value,
);

watch(
  () => [open.value, props.expectedText],
  () => {
    typedInput.value = "";
  },
);

function submitConfirm() {
  if (isActionDisabled.value) return;
  emit("confirm");
}

function cancel() {
  if (props.loading) return;
  open.value = false;
}
</script>
