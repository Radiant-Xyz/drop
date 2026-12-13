<template>
  <div class="space-y-2">
    <Combobox
      as="div"
      :model-value="track"
      nullable
      @update:model-value="selectTrack"
    >
      <ComboboxLabel class="block text-xs text-zinc-400">{{
        $t("casUploads.track")
      }}</ComboboxLabel>
      <div class="relative mt-1">
        <ComboboxInput
          :display-value="displayTrack"
          :aria-describedby="kind === 'none' ? undefined : hintId"
          :placeholder="$t('casUploads.trackPlaceholder')"
          autocomplete="off"
          class="w-full rounded-md bg-zinc-900 border border-zinc-700 pl-3 pr-10 py-2 text-sm text-zinc-100"
          @change="typeTrack"
        />
        <ComboboxButton
          :aria-label="$t('casUploads.chooseTrack')"
          class="absolute inset-y-0 right-0 flex items-center px-2 text-zinc-400"
        >
          <ChevronUpDownIcon class="size-5" aria-hidden="true" />
        </ComboboxButton>
        <ComboboxOptions
          class="absolute z-50 mt-1 max-h-60 w-full overflow-auto rounded-md border border-zinc-700 bg-zinc-900 py-1 text-sm shadow-lg focus:outline-none"
        >
          <ComboboxOption
            v-for="name in filteredTracks"
            :key="name"
            v-slot="{ active, selected }"
            :value="name"
            as="template"
          >
            <li
              :class="[
                'cursor-default px-3 py-2 break-words',
                active ? 'bg-blue-600 text-white' : 'text-zinc-100',
                selected && 'font-semibold',
              ]"
            >
              {{ name }}
            </li>
          </ComboboxOption>
          <ComboboxOption
            v-if="kind === 'new'"
            v-slot="{ active }"
            :value="track.trim()"
            as="template"
          >
            <li
              :class="[
                'cursor-default px-3 py-2 break-words',
                active ? 'bg-blue-600 text-white' : 'text-zinc-300',
              ]"
            >
              {{ $t("casUploads.createTrackOption", { track: track.trim() }) }}
            </li>
          </ComboboxOption>
          <ComboboxOption
            v-if="!filteredTracks.length && kind !== 'new'"
            value=""
            disabled
            class="px-3 py-2 text-zinc-400"
          >
            {{
              kind === "unavailable"
                ? $t("casUploads.tracksUnavailable")
                : $t("casUploads.typeTrack")
            }}
          </ComboboxOption>
        </ComboboxOptions>
      </div>
    </Combobox>
    <p v-if="kind === 'new'" :id="hintId" class="text-xs text-zinc-400">
      {{ $t("casUploads.newTrackHint", { track: track.trim() }) }}
    </p>
    <label
      v-else-if="kind === 'existing'"
      class="flex items-start gap-2 text-sm text-zinc-300"
    >
      <input v-model="advanceTrackHead" type="checkbox" class="mt-1" />
      <span
        >{{ $t("casUploads.advanceHead")
        }}<span :id="hintId" class="mt-1 block text-xs text-zinc-400">{{
          $t("casUploads.advanceHeadHint")
        }}</span></span
      >
    </label>
    <p
      v-else-if="kind === 'unavailable'"
      :id="hintId"
      class="text-xs text-zinc-400"
    >
      {{ $t("casUploads.tracksUnavailable") }}
    </p>
  </div>
</template>
<script setup lang="ts">
import {
  Combobox,
  ComboboxLabel,
  ComboboxInput,
  ComboboxButton,
  ComboboxOptions,
  ComboboxOption,
} from "@headlessui/vue";
import { ChevronUpDownIcon } from "@heroicons/vue/24/outline";
import { archiveTrackKind } from "~/utils/archive-parts";
const props = defineProps<{ tracks?: readonly string[] }>();
const track = defineModel<string>({ required: true });
const advanceTrackHead = defineModel<boolean>("advanceTrackHead", {
  required: true,
});
const hintId = useId();
const kind = computed(() => archiveTrackKind(track.value, props.tracks));
const filteredTracks = computed(() => {
  const names = props.tracks ?? [];
  if (kind.value === "existing") return names;
  return names.filter((name) =>
    name.toLowerCase().includes(track.value.trim().toLowerCase()),
  );
});
function displayTrack(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function selectTrack(value: string | null) {
  track.value = value ?? "";
}
function typeTrack(event: Event) {
  track.value = (event.target as HTMLInputElement).value;
}
</script>
