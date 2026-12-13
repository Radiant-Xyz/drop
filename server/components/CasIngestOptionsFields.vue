<template>
  <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
    <label class="block text-xs text-zinc-400"
      >{{ $t("casUploads.track") }}
      <input
        v-model="draft.track"
        type="text"
        class="mt-1 w-full rounded-md bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-zinc-100"
      />
    </label>
    <label class="block text-xs text-zinc-400"
      >{{ $t("casUploads.tags") }}
      <input
        v-model="draft.tags"
        type="text"
        class="mt-1 w-full rounded-md bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-zinc-100"
      />
    </label>
    <label class="flex items-start gap-2 text-sm text-zinc-300 md:col-span-2">
      <input
        v-model="draft.advanceTrackHead"
        type="checkbox"
        :disabled="!draft.track.trim()"
        class="mt-1"
      />
      <span
        >{{ $t("casUploads.advanceHead")
        }}<span class="mt-1 block text-xs text-zinc-400">{{
          $t("casUploads.advanceHeadHint")
        }}</span></span
      >
    </label>
    <label
      v-if="passwordSupported"
      class="block text-xs text-zinc-400 md:col-span-2"
      >{{ $t("casUploads.archiveKeyLabel") }}
      <input
        v-model="draft.password"
        type="password"
        autocomplete="off"
        :spellcheck="false"
        class="mt-1 w-full rounded-md bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-zinc-100"
      />
      <span class="mt-1 block">{{ $t("casUploads.archiveKeyHint") }}</span>
    </label>
  </div>
</template>
<script setup lang="ts">
import type { ArchiveIngestDraft } from "~/utils/archive-parts";
defineProps<{ passwordSupported: boolean }>();
const draft = defineModel<ArchiveIngestDraft>({ required: true });
</script>
