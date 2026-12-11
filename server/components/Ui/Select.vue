<template>
  <Listbox
    :model-value="modelValue"
    :disabled="disabled"
    as="div"
    class="relative"
    @update:model-value="onSelect"
  >
    <ListboxButton
      :class="[
        'relative w-full cursor-default rounded-md text-left text-zinc-100 shadow-sm ring-1 ring-inset focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:cursor-not-allowed disabled:opacity-50',
        surfaceClass,
        sizeClass,
      ]"
    >
      <span
        :class="[
          'block truncate',
          selectedOption ? 'text-zinc-100' : 'text-zinc-400',
        ]"
      >
        {{ selectedOption?.label ?? placeholder }}
      </span>
      <span
        class="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2"
      >
        <ChevronUpDownIcon
          class="size-5 text-gray-400"
          aria-hidden="true"
        />
      </span>
    </ListboxButton>

    <transition
      leave-active-class="transition ease-in duration-100"
      leave-from-class="opacity-100"
      leave-to-class="opacity-0"
    >
      <ListboxOptions
        class="absolute z-30 mt-1 max-h-60 w-full min-w-[10rem] overflow-auto rounded-md bg-zinc-900 py-1 text-sm shadow-lg ring-1 ring-zinc-800 focus:outline-none"
      >
        <ListboxOption
          v-for="opt in options"
          :key="opt.value"
          v-slot="{ active, selected }"
          :value="opt.value"
          as="template"
        >
          <li
            :class="[
              active ? 'bg-blue-600 text-white' : 'text-zinc-100',
              'relative cursor-default select-none py-2 pl-3 pr-9',
            ]"
          >
            <span
              :class="[
                selected ? 'font-semibold' : 'font-normal',
                'block truncate',
              ]"
            >
              {{ opt.label }}
            </span>
            <span
              v-if="selected"
              :class="[
                active ? 'text-white' : 'text-blue-600',
                'absolute inset-y-0 right-0 flex items-center pr-4',
              ]"
            >
              <CheckIcon class="size-5" aria-hidden="true" />
            </span>
          </li>
        </ListboxOption>
      </ListboxOptions>
    </transition>
  </Listbox>
</template>

<script setup lang="ts">
import {
  Listbox,
  ListboxButton,
  ListboxOption,
  ListboxOptions,
} from "@headlessui/vue";
import { CheckIcon, ChevronUpDownIcon } from "@heroicons/vue/20/solid";

export interface UiSelectOption {
  value: string;
  label: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    options: UiSelectOption[];
    placeholder?: string;
    disabled?: boolean;
    size?: "xs" | "sm";
    surface?: "dark" | "darker";
  }>(),
  {
    placeholder: "Select...",
    disabled: false,
    size: "sm",
    surface: "darker",
  },
);

const emit = defineEmits<{
  "update:modelValue": [value: string];
  change: [value: string];
}>();

const selectedOption = computed(() =>
  props.options.find((o) => o.value === props.modelValue),
);

const sizeClass = computed(() =>
  props.size === "xs"
    ? "py-1 pl-2.5 pr-8 text-xs leading-5"
    : "py-1.5 pl-3 pr-10 text-sm leading-6",
);

const surfaceClass = computed(() =>
  props.surface === "dark"
    ? "bg-zinc-800 ring-zinc-700"
    : "bg-zinc-950 ring-zinc-800",
);

function onSelect(val: string) {
  emit("update:modelValue", val);
  emit("change", val);
}
</script>
