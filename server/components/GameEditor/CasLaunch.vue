<template>
  <div class="p-6 max-w-6xl space-y-6 text-zinc-100">
    <!-- Header -->
    <div>
      <h2 class="text-xl font-bold font-display">
        Launch Profiles &amp; Platforms
      </h2>
      <p class="text-sm text-zinc-400">
        Configure how desktop clients launch {{ game.mName }} and which
        platforms appear in the Store. Missing executables are skipped
        automatically in priority order, and you can create reusable profiles
        for legacy versions or specific tracks.
      </p>
    </div>

    <!-- Prominent Unsaved Changes Bar -->
    <div
      v-if="dirty"
      class="sticky top-2 z-20 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/70 bg-amber-950/90 backdrop-blur px-4 py-3 shadow-lg"
    >
      <div class="text-xs text-amber-100">
        <span class="font-semibold text-amber-200">Unsaved changes</span>
        &mdash; All edits on this tab (new profiles, launch options, priority
        order, and track/snapshot assignments) are local drafts until you click
        <strong>Save Launch Configuration</strong>.
      </div>
      <div class="flex items-center gap-2 shrink-0">
        <button
          type="button"
          class="inline-flex min-h-9 items-center justify-center rounded-md bg-zinc-900/90 px-3 py-1.5 text-sm font-semibold leading-6 text-zinc-200 ring-1 ring-inset ring-zinc-700 hover:bg-zinc-800 disabled:opacity-50"
          :disabled="saving"
          @click="resetChanges"
        >
          Reset to Saved
        </button>
        <LoadingButton :loading="saving" :disabled="saving" @click="saveConfig">
          Save Launch Configuration
        </LoadingButton>
      </div>
    </div>

    <div
      v-if="errorMessage"
      class="rounded-md border border-red-700/70 bg-red-950/50 px-4 py-3 text-sm text-red-200"
    >
      {{ errorMessage }}
    </div>
    <div
      v-if="savedMessage"
      class="rounded-md border border-emerald-700/70 bg-emerald-950/50 px-4 py-3 text-sm text-emerald-200"
    >
      {{ savedMessage }}
    </div>

    <div
      v-if="loading && !state"
      class="rounded-lg bg-zinc-950 border border-zinc-800 p-5 text-sm text-zinc-400"
    >
      Loading launch configuration&hellip;
    </div>

    <template v-else-if="state">
      <!-- Profile Selector Bar -->
      <div class="rounded-lg bg-zinc-950 border border-zinc-800 p-4 space-y-4">
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div class="flex flex-wrap items-center gap-2">
            <button
              v-for="profile in profiles"
              :key="profile.profileId"
              type="button"
              :class="[
                'inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-semibold transition-colors border',
                selectedProfileId === profile.profileId
                  ? 'border-blue-500 bg-blue-600/20 text-blue-100'
                  : 'border-zinc-700 bg-zinc-900 text-zinc-300 hover:border-zinc-500',
              ]"
              @click="selectedProfileId = profile.profileId"
            >
              <span>{{ profile.name }}</span>
              <span
                v-if="profile.isDefault"
                class="rounded-full bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-medium text-emerald-300"
              >
                Default
              </span>
              <span class="text-[11px] text-zinc-400">
                ({{ profile.launches.length }})
              </span>
            </button>
          </div>

          <div class="flex items-center gap-2">
            <input
              v-model="newProfileName"
              type="text"
              placeholder="New profile (e.g. Legacy v1–2.4)"
              class="block w-60 rounded-md border-0 bg-zinc-900 py-1.5 px-3 text-sm leading-6 text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-800 placeholder:text-zinc-500 focus:ring-2 focus:ring-inset focus:ring-blue-600"
              @keyup.enter="createProfile"
            />
            <button
              type="button"
              class="inline-flex min-h-9 items-center rounded-md bg-zinc-800 px-3 py-1.5 text-sm font-semibold leading-6 text-zinc-100 ring-1 ring-inset ring-zinc-700 hover:bg-zinc-700 disabled:opacity-50"
              :disabled="!newProfileName.trim()"
              @click="createProfile"
            >
              + Add Profile
            </button>
          </div>
        </div>

        <!-- Active Profile Editor -->
        <div
          v-if="activeProfile"
          class="border-t border-zinc-800 pt-4 space-y-4"
        >
          <div class="flex flex-wrap items-center justify-between gap-3">
            <div class="flex items-center gap-3">
              <input
                v-model="activeProfile.name"
                type="text"
                class="block rounded-md border-0 bg-zinc-900 py-1.5 px-3 text-sm font-semibold leading-6 text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-800 focus:ring-2 focus:ring-inset focus:ring-blue-600"
                @input="dirty = true"
              />
              <span
                v-if="activeProfile.isDefault"
                class="text-xs text-emerald-300"
              >
                Used automatically by any track or snapshot without an assigned
                profile.
              </span>
            </div>
            <div class="flex items-center gap-2">
              <button
                v-if="!activeProfile.isDefault"
                type="button"
                class="inline-flex min-h-9 items-center rounded-md bg-zinc-800 px-3 py-1.5 text-sm font-medium leading-6 text-zinc-200 ring-1 ring-inset ring-zinc-700 hover:bg-zinc-700"
                @click="setAsDefault(activeProfile.profileId)"
              >
                Set as Default
              </button>
              <button
                v-if="!activeProfile.isDefault"
                type="button"
                class="inline-flex min-h-9 items-center rounded-md bg-red-900/60 px-3 py-1.5 text-sm font-medium leading-6 text-red-200 hover:bg-red-800/80"
                @click="deleteProfile(activeProfile.profileId)"
              >
                Delete Profile
              </button>
            </div>
          </div>

          <p class="text-xs text-zinc-400">
            Entries are checked in priority order (top to bottom). If an
            executable does not exist in an installed version (for example,
            <code class="text-zinc-300">NewGame.exe</code> on an older build),
            the desktop client automatically skips it and uses the next matching
            entry.
          </p>

          <div
            v-if="activeProfile.launches.length === 0"
            class="rounded-md border border-dashed border-zinc-800 p-4 text-xs text-zinc-500"
          >
            No launch entries in this profile yet. Add one below.
          </div>

          <div v-else class="space-y-2">
            <div
              v-for="(entry, idx) in activeProfile.launches"
              :key="entry.launchId"
              class="grid grid-cols-1 md:grid-cols-12 gap-3 items-end rounded-md bg-zinc-900/70 border border-zinc-800 p-3"
            >
              <div
                class="md:col-span-1 flex md:flex-col items-center justify-center gap-1"
              >
                <button
                  type="button"
                  title="Move up (higher priority)"
                  class="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] leading-none text-zinc-300 hover:bg-zinc-700 disabled:opacity-30"
                  :disabled="idx === 0"
                  @click="moveLaunch(idx, -1)"
                >
                  ▲
                </button>
                <button
                  type="button"
                  title="Move down (lower priority)"
                  class="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] leading-none text-zinc-300 hover:bg-zinc-700 disabled:opacity-30"
                  :disabled="idx === activeProfile.launches.length - 1"
                  @click="moveLaunch(idx, 1)"
                >
                  ▼
                </button>
              </div>
              <div class="md:col-span-2">
                <label
                  class="block text-sm font-medium leading-6 text-zinc-100"
                >
                  Label
                </label>
                <input
                  v-model="entry.name"
                  type="text"
                  placeholder="Play"
                  class="mt-2 block w-full rounded-md border-0 bg-zinc-950 py-1.5 px-3 text-sm leading-6 text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-800 placeholder:text-zinc-500 focus:ring-2 focus:ring-inset focus:ring-blue-600"
                  @input="dirty = true"
                />
              </div>
              <div class="md:col-span-2">
                <SelectorPlatform
                  :model-value="entry.platform"
                  @update:model-value="
                    (v) => {
                      if (v) {
                        entry.platform = v;
                        dirty = true;
                      }
                    }
                  "
                >
                  Platform
                </SelectorPlatform>
              </div>
              <div class="md:col-span-4">
                <label
                  class="block text-sm font-medium leading-6 text-zinc-100"
                >
                  Executable Path (relative to install folder)
                </label>
                <input
                  v-model="entry.command"
                  type="text"
                  placeholder="e.g. Game.exe or start.sh"
                  class="mt-2 block w-full rounded-md border-0 bg-zinc-950 py-1.5 px-3 text-sm leading-6 font-mono text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-800 placeholder:text-zinc-500 focus:ring-2 focus:ring-inset focus:ring-blue-600"
                  @input="dirty = true"
                />
              </div>
              <div class="md:col-span-2">
                <label
                  class="block text-sm font-medium leading-6 text-zinc-100"
                >
                  UMU ID (optional)
                </label>
                <input
                  v-model="entry.umuIdOverride"
                  type="text"
                  placeholder="e.g. umu-..."
                  class="mt-2 block w-full rounded-md border-0 bg-zinc-950 py-1.5 px-3 text-sm leading-6 text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-800 placeholder:text-zinc-500 focus:ring-2 focus:ring-inset focus:ring-blue-600"
                  @input="dirty = true"
                />
              </div>
              <div class="md:col-span-1 flex justify-end">
                <button
                  type="button"
                  title="Remove launch option"
                  class="transition rounded-md p-2 bg-zinc-900/60 hover:bg-red-600/15 text-zinc-400 hover:text-red-500"
                  @click="removeLaunch(idx)"
                >
                  <TrashIcon class="size-5" aria-hidden="true" />
                </button>
              </div>
            </div>
          </div>

          <!-- Quick Add Row -->
          <div class="flex flex-wrap items-center gap-2 pt-1">
            <UiSelect
              v-if="state.detectedExecutables.length > 0"
              v-model="selectedDetectedExe"
              class="min-w-[18rem] max-w-md flex-1"
              :options="detectedExeOptions"
              placeholder="Pick detected executable from latest snapshot..."
              surface="dark"
            />
            <button
              type="button"
              class="inline-flex min-h-9 items-center rounded-md bg-zinc-800 px-3 py-1.5 text-sm font-semibold leading-6 text-zinc-100 ring-1 ring-inset ring-zinc-700 hover:bg-zinc-700"
              @click="addLaunch"
            >
              + Add Launch Option
            </button>
          </div>
        </div>
      </div>

      <!-- Profile Assignments (Tracks & Snapshots) -->
      <div
        v-if="profiles.length > 1"
        class="rounded-lg bg-zinc-950 border border-zinc-800 p-5 space-y-5"
      >
        <div>
          <h3 class="text-base font-semibold">Profile Assignments</h3>
          <p class="text-xs text-zinc-400 mt-0.5">
            Resolution order: <strong>Snapshot assignment</strong> &rarr;
            <strong>Track assignment</strong> &rarr; <strong>Default</strong>.
            Leave unassigned to inherit automatically.
          </p>
        </div>

        <!-- Track Assignments -->
        <div v-if="state.tracks.length > 0" class="space-y-2">
          <div
            class="text-xs font-semibold uppercase tracking-wide text-zinc-400"
          >
            Release Tracks
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-2">
            <div
              v-for="track in state.tracks"
              :key="track.name"
              class="flex items-center justify-between gap-3 rounded bg-zinc-900/70 border border-zinc-800 px-3 py-2 text-xs"
            >
              <span class="font-semibold text-blue-300">{{ track.name }}</span>
              <UiSelect
                class="w-48"
                :model-value="getAssignment('track', track.name)"
                :options="trackProfileOptions"
                @change="(v) => setAssignment('track', track.name, v)"
              />
            </div>
          </div>
        </div>

        <!-- Snapshot Assignments (with bulk assign) -->
        <div v-if="state.snapshots.length > 0" class="space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div
              class="text-xs font-semibold uppercase tracking-wide text-zinc-400"
            >
              Snapshots ({{ state.snapshots.length }})
            </div>
            <div
              v-if="selectedSnapshots.length > 0"
              class="flex flex-wrap items-center gap-2 text-xs"
            >
              <span class="text-zinc-300">
                {{ selectedSnapshots.length }} selected:
              </span>
              <UiSelect
                v-model="bulkProfileId"
                class="w-56"
                :options="snapshotProfileOptions"
                surface="dark"
              />
              <button
                type="button"
                class="inline-flex min-h-9 items-center rounded-md bg-blue-600 px-3 py-1.5 text-sm font-semibold leading-6 text-white hover:bg-blue-500"
                @click="applyBulkAssignment"
              >
                Apply to Selected
              </button>
              <button
                type="button"
                class="text-zinc-400 hover:text-zinc-200"
                @click="selectedSnapshots = []"
              >
                Clear
              </button>
            </div>
          </div>

          <div class="space-y-1.5">
            <div
              v-for="snap in state.snapshots"
              :key="snap.treeHash"
              class="flex flex-wrap items-center justify-between gap-3 rounded bg-zinc-900/70 border border-zinc-800 px-3 py-2 text-xs"
            >
              <label class="flex items-center gap-2.5 min-w-0 cursor-pointer">
                <input
                  v-model="selectedSnapshots"
                  type="checkbox"
                  :value="snap.treeHash"
                  class="rounded border-zinc-600 bg-zinc-950 text-blue-600"
                />
                <span class="font-medium text-zinc-100 truncate">
                  {{ snap.sourceName ?? snap.treeHash.slice(0, 12) }}
                </span>
                <span
                  v-for="tag in tagsForSnapshot(snap.treeHash)"
                  :key="tag"
                  class="rounded-full bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300"
                >
                  {{ tag }}
                </span>
                <span class="font-mono text-zinc-500">
                  {{ snap.treeHash.slice(0, 10) }}
                </span>
              </label>
              <UiSelect
                class="w-48"
                :model-value="getAssignment('snapshot', snap.treeHash)"
                :options="snapshotProfileOptions"
                @change="(v) => setAssignment('snapshot', snap.treeHash, v)"
              />
            </div>
          </div>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { TrashIcon } from "@heroicons/vue/24/outline";
import type { SerializeObject } from "nitropack";
import type { Platform } from "~/prisma/client/enums";
import type { AdminFetchGameType } from "~/server/api/v1/admin/game/[id]/index.get";

interface LaunchEntryDraft {
  launchId: string;
  name: string;
  command: string;
  platform: Platform;
  umuIdOverride: string;
}

interface LaunchProfileDraft {
  profileId: string;
  name: string;
  isDefault: boolean;
  launches: LaunchEntryDraft[];
}

interface LaunchAssignment {
  refKind: "track" | "snapshot";
  refKey: string;
  profileId: string;
}

interface CasAdminLaunchState {
  snapshots: Array<{
    treeHash: string;
    sourceName: string | null;
    createdAt: string;
  }>;
  tracks: Array<{ name: string; headTreeHash: string }>;
  tags: Array<{ name: string; treeHash: string }>;
  detectedExecutables: string[];
  launchProfiles: Array<{
    profileId: string;
    name: string;
    isDefault: boolean;
    launches: Array<{
      launchId: string;
      name: string;
      command: string;
      platform: "Windows" | "Linux" | "macOS";
      umuIdOverride: string | null;
    }>;
  }>;
  launchAssignments: LaunchAssignment[];
}

const game = defineModel<SerializeObject<AdminFetchGameType>>({
  required: true,
});

const emit = defineEmits<{
  dirtyChange: [dirty: boolean];
  saved: [];
}>();

const state = ref<CasAdminLaunchState | null>(null);
const loading = ref(true);
const saving = ref(false);
const dirty = ref(false);

watch(dirty, (val) => {
  emit("dirtyChange", val);
});

onUnmounted(() => {
  emit("dirtyChange", false);
});
const errorMessage = ref<string | null>(null);
const savedMessage = ref<string | null>(null);

const profiles = ref<LaunchProfileDraft[]>([]);
const assignments = ref<LaunchAssignment[]>([]);
const selectedProfileId = ref("");
const newProfileName = ref("");
const selectedDetectedExe = ref("");
const selectedSnapshots = ref<string[]>([]);
const bulkProfileId = ref("");

const detectedExeOptions = computed(() => [
  { value: "", label: "Pick detected executable from latest snapshot..." },
  ...(state.value?.detectedExecutables ?? []).map((exe) => ({
    value: exe,
    label: exe,
  })),
]);

const trackProfileOptions = computed(() => [
  { value: "", label: "Inherit (Default)" },
  ...profiles.value.map((p) => ({
    value: p.profileId,
    label: p.isDefault ? `${p.name} (Default)` : p.name,
  })),
]);

const snapshotProfileOptions = computed(() => [
  { value: "", label: "Inherit (Track / Default)" },
  ...profiles.value.map((p) => ({
    value: p.profileId,
    label: p.isDefault ? `${p.name} (Default)` : p.name,
  })),
]);

const activeProfile = computed(
  () =>
    profiles.value.find((p) => p.profileId === selectedProfileId.value) ??
    profiles.value[0] ??
    null,
);

function tagsForSnapshot(treeHash: string): string[] {
  return (state.value?.tags ?? [])
    .filter((t) => t.treeHash === treeHash)
    .map((t) => t.name);
}

function hydrateDraftsFromState(res: CasAdminLaunchState) {
  profiles.value = res.launchProfiles.map((p) => ({
    profileId: p.profileId,
    name: p.name,
    isDefault: p.isDefault,
    launches: p.launches.map((l) => ({
      launchId: l.launchId,
      name: l.name,
      command: l.command,
      platform: l.platform,
      umuIdOverride: l.umuIdOverride ?? "",
    })),
  }));
  assignments.value = res.launchAssignments.map((a) => ({ ...a }));
  if (
    !selectedProfileId.value ||
    !profiles.value.some((p) => p.profileId === selectedProfileId.value)
  ) {
    selectedProfileId.value = profiles.value[0]?.profileId ?? "";
  }
  selectedSnapshots.value = [];
  newProfileName.value = "";
  selectedDetectedExe.value = "";
  dirty.value = false;
}

function resetChanges() {
  if (!state.value) return;
  hydrateDraftsFromState(state.value);
  errorMessage.value = null;
  savedMessage.value = null;
}

async function loadState() {
  loading.value = true;
  errorMessage.value = null;
  try {
    const res = await $fetch<CasAdminLaunchState>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}`,
    );
    state.value = res;
    hydrateDraftsFromState(res);
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadState();
});

function createProfile() {
  const name = newProfileName.value.trim();
  if (!name) return;
  const id = crypto.randomUUID();
  profiles.value.push({
    profileId: id,
    name,
    isDefault: profiles.value.length === 0,
    launches: [],
  });
  selectedProfileId.value = id;
  newProfileName.value = "";
  dirty.value = true;
  savedMessage.value = null;
}

function setAsDefault(profileId: string) {
  for (const p of profiles.value) {
    p.isDefault = p.profileId === profileId;
  }
  dirty.value = true;
  savedMessage.value = null;
}

function deleteProfile(profileId: string) {
  profiles.value = profiles.value.filter((p) => p.profileId !== profileId);
  assignments.value = assignments.value.filter(
    (a) => a.profileId !== profileId,
  );
  if (selectedProfileId.value === profileId) {
    selectedProfileId.value = profiles.value[0]?.profileId ?? "";
  }
  dirty.value = true;
  savedMessage.value = null;
}

function addLaunch() {
  if (!activeProfile.value) return;
  const exe = selectedDetectedExe.value.trim();
  const lower = exe.toLowerCase();
  const platform: "Windows" | "Linux" | "macOS" = lower.endsWith(".exe")
    ? "Windows"
    : lower.endsWith(".sh") ||
        lower.endsWith(".x86_64") ||
        lower.endsWith(".appimage")
      ? "Linux"
      : "Windows";
  activeProfile.value.launches.push({
    launchId: crypto.randomUUID(),
    name: activeProfile.value.launches.length === 0 ? "Play" : "Launch",
    command: exe,
    platform,
    umuIdOverride: "",
  });
  selectedDetectedExe.value = "";
  dirty.value = true;
  savedMessage.value = null;
}

function removeLaunch(idx: number) {
  if (!activeProfile.value) return;
  activeProfile.value.launches.splice(idx, 1);
  dirty.value = true;
  savedMessage.value = null;
}

function moveLaunch(idx: number, delta: -1 | 1) {
  if (!activeProfile.value) return;
  const list = activeProfile.value.launches;
  const target = idx + delta;
  if (target < 0 || target >= list.length) return;
  const [item] = list.splice(idx, 1);
  list.splice(target, 0, item);
  dirty.value = true;
  savedMessage.value = null;
}

function getAssignment(refKind: "track" | "snapshot", refKey: string): string {
  return (
    assignments.value.find((a) => a.refKind === refKind && a.refKey === refKey)
      ?.profileId ?? ""
  );
}

function setAssignment(
  refKind: "track" | "snapshot",
  refKey: string,
  profileId: string,
) {
  assignments.value = assignments.value.filter(
    (a) => !(a.refKind === refKind && a.refKey === refKey),
  );
  if (profileId) {
    assignments.value.push({ refKind, refKey, profileId });
  }
  dirty.value = true;
  savedMessage.value = null;
}

function applyBulkAssignment() {
  for (const treeHash of selectedSnapshots.value) {
    setAssignment("snapshot", treeHash, bulkProfileId.value);
  }
  selectedSnapshots.value = [];
}

async function saveConfig() {
  saving.value = true;
  errorMessage.value = null;
  savedMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/launches`,
      {
        method: "PUT",
        body: {
          profiles: profiles.value.map((p) => ({
            profileId: p.profileId,
            name: p.name.trim() || "Default",
            isDefault: p.isDefault,
            launches: p.launches.map((l) => ({
              launchId: l.launchId,
              name: l.name.trim() || "Play",
              command: l.command.trim(),
              platform: l.platform,
              umuIdOverride: l.umuIdOverride.trim() || null,
            })),
          })),
          assignments: assignments.value,
        },
      },
    );
    dirty.value = false;
    emit("saved");
    savedMessage.value =
      "Launch profiles & assignments saved and synced to connected clients.";
    await loadState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    saving.value = false;
  }
}
</script>
