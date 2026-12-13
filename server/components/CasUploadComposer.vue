<template>
  <div class="space-y-4">
    <p class="text-xs text-zinc-400">{{ $t("casUploads.queueHelp") }}</p>
    <label class="block text-xs text-zinc-400"
      >{{ $t("casUploads.selectMany") }}
      <input
        ref="picker"
        type="file"
        multiple
        class="mt-2 block w-full text-sm text-zinc-300 file:mr-4 file:rounded-md file:border-0 file:bg-zinc-800 file:px-3 file:py-2 file:text-sm file:font-semibold file:text-zinc-100"
        @change="selectFiles"
      />
    </label>
    <p v-if="error" role="alert" class="text-sm text-red-300">{{ error }}</p>
    <section
      v-for="(draft, index) in drafts"
      :key="draft.id"
      class="space-y-3 rounded border border-zinc-700 p-3"
      :aria-label="draft.files[0]!.name"
    >
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <h4 class="break-words text-sm font-semibold">
            {{ draft.files[0]!.name }}
          </h4>
          <p class="text-xs text-zinc-400">
            {{ $t("casUploads.parts", { count: draft.files.length }) }}
          </p>
        </div>
        <button
          type="button"
          class="rounded px-2 py-1 text-xs text-red-300 hover:bg-zinc-800"
          @click="drafts.splice(index, 1)"
        >
          {{ $t("casUploads.removeDraft") }}
        </button>
      </div>
      <ul
        v-if="draft.files.length > 1"
        class="max-h-24 overflow-y-auto text-xs text-zinc-400"
      >
        <li v-for="file in draft.files" :key="file.name" class="break-words">
          {{ file.name }}
        </li>
      </ul>
      <CasIngestOptionsFields
        v-model="draft.options"
        :password-supported="archiveSupportsPassword(draft.files[0]!.name)"
        :tracks="tracks"
      />
    </section>
    <div v-if="drafts.length" class="flex justify-end">
      <button
        type="button"
        class="rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500"
        :disabled="submitting"
        @click="enqueue"
      >
        {{ $t("casUploads.addQueue", { count: drafts.length }) }}
      </button>
    </div>
  </div>
</template>
<script setup lang="ts">
import { casUploadErrorMessage } from "~/utils/cas-upload-error";
import {
  groupArchiveFiles,
  archiveSupportsPassword,
  ingestOptionsForTracks,
  type ArchiveIngestDraft,
} from "~/utils/archive-parts";
const props = defineProps<{
  gameId: string;
  gameName: string;
  tracks?: readonly string[];
}>();
const emit = defineEmits<{ ingestStarted: [taskId: string] }>();
const { startArchiveUpload, waitForUploadRegistration } = useCasUploads();
const picker = ref<HTMLInputElement | null>(null);
// File objects and passwords remain component-local; no persisted/serialized UI state.
const drafts = ref<
  Array<{ id: string; files: File[]; options: ArchiveIngestDraft }>
>([]);
const error = ref<string | null>(null);
const submitting = ref(false);
function selectFiles(event: Event) {
  const input = event.target as HTMLInputElement;
  try {
    const groups = groupArchiveFiles(
      Array.from(input.files ?? []).map((file) => ({
        filename: file.name,
        totalSize: file.size,
        file,
      })),
    );
    drafts.value.push(
      ...groups.map((group) => ({
        id: crypto.randomUUID(),
        files: group.map((part) => part.file),
        options: { track: "", tags: "", password: "", advanceTrackHead: false },
      })),
    );
    error.value = null;
    input.value = "";
  } catch (reason) {
    error.value = casUploadErrorMessage(reason);
  }
}
async function enqueue() {
  if (submitting.value) return;
  submitting.value = true;
  try {
    const prepared = drafts.value.map((draft) => ({
      draft,
      options: ingestOptionsForTracks(draft.options, props.tracks),
    }));
    for (const { draft, options } of prepared) {
      const job = startArchiveUpload({
        gameId: props.gameId,
        gameName: props.gameName,
        files: [...draft.files],
        password: draft.options.password || undefined,
        getTrack: () => options.track ?? "",
        getTags: () => options.tags,
        advanceTrackHead: options.advanceTrackHead,
        onIngestStarted: (taskId) => emit("ingestStarted", taskId),
      });
      await waitForUploadRegistration(job.id);
      const index = drafts.value.findIndex((item) => item.id === draft.id);
      if (index >= 0) drafts.value.splice(index, 1);
    }
    error.value = null;
  } catch (reason) {
    error.value = casUploadErrorMessage(reason);
  } finally {
    submitting.value = false;
  }
}
</script>
