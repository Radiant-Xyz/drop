<template>
  <ModalTemplate v-model="open">
    <template #default>
      <form class="space-y-4" @submit.prevent="submit">
      <div class="space-y-1">
        <DialogTitle class="text-base font-semibold leading-6 text-zinc-100">
          Add Game
        </DialogTitle>
        <p class="text-xs text-zinc-400">
          Add a game directly to your library — no pre-existing folder on disk
          is required. You can upload game archives on the Versions tab right
          after.
        </p>
      </div>

      <div
        v-if="errorMsg"
        class="rounded-md bg-red-600/15 border border-red-500/30 p-3 text-xs text-red-300"
      >
        {{ errorMsg }}
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <div>
          <label
            for="cas-game-library"
            class="block text-sm font-medium text-zinc-200 mb-1"
          >
            Library
          </label>
          <select
            id="cas-game-library"
            v-model="selectedLibraryId"
            required
            class="block w-full rounded-md border-0 py-2 px-3 bg-zinc-800 text-zinc-100 ring-1 ring-inset ring-zinc-700 focus:ring-2 focus:ring-inset focus:ring-blue-600 sm:text-sm"
          >
            <option
              v-for="lib in casLibraries"
              :key="lib.id"
              :value="lib.id"
            >
              {{ lib.name }} ({{
                lib.backend === "SharedContentAddressableStorage"
                  ? "Shared CAS"
                  : "Per-Game CAS"
              }})
            </option>
          </select>
        </div>

        <div>
          <label
            for="cas-game-type"
            class="block text-sm font-medium text-zinc-200 mb-1"
          >
            Type
          </label>
          <select
            id="cas-game-type"
            v-model="gameType"
            class="block w-full rounded-md border-0 py-2 px-3 bg-zinc-800 text-zinc-100 ring-1 ring-inset ring-zinc-700 focus:ring-2 focus:ring-inset focus:ring-blue-600 sm:text-sm"
          >
            <option value="Game">Game</option>
            <option value="Emulator">Emulator</option>
            <option value="Dependency">Dependency</option>
          </select>
        </div>
      </div>

      <div>
        <label
          for="cas-game-name"
          class="block text-sm font-medium text-zinc-200 mb-1"
        >
          Game Name
        </label>
        <div class="flex gap-2">
          <input
            id="cas-game-name"
            v-model="gameName"
            type="text"
            required
            placeholder="e.g. Hollow Knight"
            class="block w-full rounded-md border-0 py-2 px-3 bg-zinc-800 text-zinc-100 ring-1 ring-inset ring-zinc-700 placeholder:text-zinc-500 focus:ring-2 focus:ring-inset focus:ring-blue-600 sm:text-sm"
          />
          <button
            type="button"
            :disabled="searching || !gameName.trim()"
            class="shrink-0 rounded-md bg-zinc-800 px-3 py-2 text-xs font-semibold text-zinc-200 ring-1 ring-inset ring-zinc-700 hover:bg-zinc-700 disabled:opacity-50"
            @click="searchMetadata"
          >
            {{ searching ? "Searching..." : "Search Metadata" }}
          </button>
        </div>
        <p class="mt-1 text-xs text-zinc-500">
          Optional: search configured metadata providers to automatically pull
          cover art and descriptions, or leave unselected to create a manual
          entry.
        </p>
      </div>

      <div v-if="searchError" class="text-xs text-amber-400">
        {{ searchError }}
      </div>

      <div v-if="searchResults.length > 0" class="space-y-2">
        <div class="flex items-center justify-between">
          <span class="text-xs font-medium text-zinc-300">
            Metadata match (optional)
          </span>
          <button
            v-if="selectedMetadata"
            type="button"
            class="text-xs text-zinc-400 hover:text-zinc-200"
            @click="selectedMetadata = null"
          >
            Clear selection (create manually)
          </button>
        </div>
        <div
          class="max-h-52 overflow-y-auto space-y-1.5 rounded-md border border-zinc-800 bg-zinc-950/60 p-2"
        >
          <button
            v-for="item in searchResults"
            :key="`${item.sourceId}:${item.id}`"
            type="button"
            :class="[
              'w-full text-left rounded-md px-3 py-2 text-xs flex items-center justify-between gap-3 transition-colors border',
              selectedMetadata?.id === item.id &&
              selectedMetadata?.sourceId === item.sourceId
                ? 'border-blue-500 bg-blue-600/15 text-zinc-100'
                : 'border-transparent bg-zinc-900/70 text-zinc-300 hover:bg-zinc-800',
            ]"
            @click="selectedMetadata = item"
          >
            <span class="font-medium truncate">{{ item.name }}</span>
            <span
              class="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400"
            >
              {{ item.sourceName }}
            </span>
          </button>
        </div>
      </div>

        <button class="hidden" type="submit" />
      </form>
    </template>

    <template #buttons="{ close }">
      <LoadingButton
        :loading="submitting"
        :disabled="!selectedLibraryId || !gameName.trim()"
        class="w-full sm:w-fit"
        @click="submit"
      >
        {{ selectedMetadata ? "Import with Metadata" : "Create Game" }}
      </LoadingButton>
      <button
        type="button"
        class="mt-3 inline-flex w-full justify-center rounded-md bg-zinc-800 px-3 py-2 text-sm font-semibold text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-800 hover:bg-zinc-900 sm:mt-0 sm:w-auto"
        @click="() => close()"
      >
        Cancel
      </button>
    </template>
  </ModalTemplate>
</template>

<script setup lang="ts">
import { DialogTitle } from "@headlessui/vue";
import type { WorkingLibrarySource } from "~/server/api/v1/admin/library/sources/index.get";

interface MetadataSearchResult {
  id: string;
  name: string;
  sourceId: string;
  sourceName: string;
}

const open = defineModel<boolean>({ required: true });

const props = defineProps<{
  casLibraries: WorkingLibrarySource[];
}>();

const emit = defineEmits<{
  created: [payload: { taskId: string; withMetadata: boolean }];
}>();

const selectedLibraryId = ref("");
const gameName = ref("");
const gameType = ref<"Game" | "Emulator" | "Dependency">("Game");
const searching = ref(false);
const searchError = ref("");
const searchResults = ref<MetadataSearchResult[]>([]);
const selectedMetadata = ref<MetadataSearchResult | null>(null);
const submitting = ref(false);
const errorMsg = ref("");

watch(
  () => [open.value, props.casLibraries] as const,
  ([isOpen, libs]) => {
    if (isOpen) {
      errorMsg.value = "";
      searchError.value = "";
      if (!selectedLibraryId.value && libs.length > 0) {
        selectedLibraryId.value = libs[0].id;
      }
    }
  },
  { immediate: true },
);

async function searchMetadata() {
  const q = gameName.value.trim();
  if (!q) return;
  searching.value = true;
  searchError.value = "";
  searchResults.value = [];
  selectedMetadata.value = null;
  try {
    const results = await $dropFetch<MetadataSearchResult[]>(
      "/api/v1/admin/import/game/search",
      {
        query: { q },
      },
    );
    searchResults.value = results;
    if (results.length === 0) {
      searchError.value =
        "No metadata matches found. You can still create the game manually.";
    }
  } catch {
    searchError.value =
      "No metadata providers returned results. You can still create the game manually.";
  } finally {
    searching.value = false;
  }
}

async function submit() {
  if (!selectedLibraryId.value || !gameName.value.trim()) return;
  submitting.value = true;
  errorMsg.value = "";
  try {
    const res = await $dropFetch<{ taskId: string }>(
      "/api/v1/cas/admin/games",
      {
        method: "POST",
        body: {
          libraryId: selectedLibraryId.value,
          name: gameName.value.trim(),
          type: gameType.value,
          metadata: selectedMetadata.value
            ? {
                id: selectedMetadata.value.id,
                sourceId: selectedMetadata.value.sourceId,
                name: selectedMetadata.value.name,
              }
            : undefined,
        },
      },
    );
    const withMetadata = Boolean(selectedMetadata.value);
    gameName.value = "";
    searchResults.value = [];
    selectedMetadata.value = null;
    open.value = false;
    emit("created", { taskId: res.taskId, withMetadata });
  } catch (err: unknown) {
    errorMsg.value =
      err instanceof Error ? err.message : "Failed to create game.";
  } finally {
    submitting.value = false;
  }
}
</script>
