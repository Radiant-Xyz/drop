<template>
  <div>
    <div class="sm:flex sm:items-center">
      <div class="sm:flex-auto">
        <h1 class="text-base font-semibold text-zinc-100">
          {{ $t("library.admin.sources.sources") }}
        </h1>
        <p class="mt-2 text-sm text-zinc-400">
          {{ $t("library.admin.sources.desc") }}
        </p>
      </div>
      <div class="mt-4 sm:ml-16 sm:mt-0 sm:flex-none">
        <button
          class="block rounded-md bg-blue-600 px-3 py-2 text-center text-sm font-semibold text-white shadow-sm hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
          @click="startCreate"
        >
          {{ $t("common.create") }}
        </button>
      </div>
    </div>
    <div class="mt-4 flow-root">
      <SourceTable
        :sources="sources"
        :measure-cas-storage="!token"
        :edit-source="edit"
        :delete-source="deleteSource"
        :manage-source="token ? undefined : manage"
      />
    </div>

    <ModalTemplate
      :model-value="actionSourceOpen"
      @update:model-value="
        (value) => {
          if (!modalLoading) actionSourceOpen = !!value;
        }
      "
    >
      <template #default>
        <div>
          <DialogTitle
            v-if="createMode"
            as="h3"
            class="text-lg font-medium leading-6 text-white"
          >
            {{ $t("library.admin.sources.create") }}
          </DialogTitle>
          <DialogTitle
            v-else
            as="h3"
            class="text-lg font-medium leading-6 text-white"
          >
            {{
              isManagedSource
                ? $t("casMaintenance.manageLibrary", {
                    name: currentSource?.name,
                  })
                : $t("library.admin.sources.edit")
            }}
          </DialogTitle>
          <p class="mt-1 text-zinc-400 text-sm">
            {{
              isManagedSource
                ? $t("casMaintenance.manageHelp")
                : $t("library.admin.sources.createDesc")
            }}
          </p>
        </div>
        <div
          v-if="isManagedSource"
          class="flex border-b border-zinc-700"
          role="tablist"
          :aria-label="$t('casMaintenance.librarySections')"
        >
          <button
            v-for="tab in sourceTabs"
            :id="`library-${tab.id}-tab`"
            :key="tab.id"
            :ref="
              (el) => {
                sourceTabButtons[tab.id] = el as HTMLButtonElement | null;
              }
            "
            type="button"
            role="tab"
            :aria-selected="activeSourceTab === tab.id"
            :aria-controls="`library-${tab.id}-panel`"
            :tabindex="activeSourceTab === tab.id ? 0 : -1"
            :disabled="modalLoading"
            :class="[
              'border-b-2 px-4 py-2 text-sm font-medium',
              activeSourceTab === tab.id
                ? 'border-blue-500 text-blue-400'
                : 'border-transparent text-zinc-400 hover:text-zinc-100',
            ]"
            @click="activeSourceTab = tab.id"
            @keydown.left.prevent="
              focusSourceTab(tab.id === 'settings' ? 'maintenance' : 'settings')
            "
            @keydown.right.prevent="
              focusSourceTab(tab.id === 'settings' ? 'maintenance' : 'settings')
            "
          >
            {{ tab.label }}
          </button>
        </div>
        <div
          v-if="isManagedSource && currentSource"
          v-show="activeSourceTab === 'maintenance'"
          id="library-maintenance-panel"
          role="tabpanel"
          aria-labelledby="library-maintenance-tab"
        >
          <CasLibraryMaintenance
            :key="currentSource.id"
            :library="currentSource"
            :disabled="!currentSource.working"
          />
        </div>
        <form
          v-show="!isManagedSource || activeSourceTab === 'settings'"
          id="library-settings-panel"
          :role="isManagedSource ? 'tabpanel' : undefined"
          :aria-labelledby="
            isManagedSource ? 'library-settings-tab' : undefined
          "
          class="mt-2 space-y-4"
          @submit.prevent="() => performActionSource_wrapper()"
        >
          <div>
            <label
              for="name"
              class="block text-sm font-medium leading-6 text-zinc-100"
              >{{ $t("common.name") }}</label
            >
            <p class="text-zinc-400 block text-xs font-medium leading-6">
              {{ $t("library.admin.sources.nameDesc") }}
            </p>
            <div class="mt-2">
              <input
                id="name"
                v-model="sourceName"
                name="name"
                type="text"
                autocomplete="name"
                :placeholder="$t('library.admin.sources.namePlaceholder')"
                class="block w-full rounded-md border-0 py-1.5 px-3 bg-zinc-800 disabled:bg-zinc-900/80 text-zinc-100 disabled:text-zinc-400 shadow-sm ring-1 ring-inset ring-zinc-700 disabled:ring-zinc-800 placeholder:text-zinc-400 focus:ring-2 focus:ring-inset focus:ring-blue-600 sm:text-sm sm:leading-6"
              />
            </div>
          </div>
          <div v-if="createMode">
            <label class="block text-sm font-medium leading-6 text-zinc-100">{{
              $t("type")
            }}</label>
            <p class="text-zinc-400 block text-xs font-medium leading-6">
              {{ $t("library.admin.sources.typeDesc") }}
            </p>

            <RadioGroup v-model="currentSourceOption" class="mt-2">
              <RadioGroupLabel class="sr-only">{{
                $t("type")
              }}</RadioGroupLabel>
              <div class="space-y-4">
                <RadioGroupOption
                  v-for="[source, metadata] in optionsMetadataIter"
                  :key="source"
                  v-slot="{ checked }"
                  as="template"
                  :value="source"
                >
                  <div
                    :class="[
                      'relative block cursor-pointer bg-zinc-800 rounded-lg border border-zinc-900 px-2 py-2 shadow-sm focus:outline-none sm:flex sm:justify-between',
                    ]"
                  >
                    <span class="flex items-center gap-x-4">
                      <div>
                        <component
                          :is="metadata.icon"
                          class="size-12 bg-zinc-900 rounded-xl p-3 text-zinc-400"
                        />
                      </div>
                      <span class="flex flex-col text-sm">
                        <RadioGroupLabel
                          as="span"
                          class="font-semibold text-zinc-100 inline-flex items-center flex-wrap gap-x-2 gap-y-1"
                        >
                          <span>{{ metadata.title }}</span>
                          <span class="font-mono text-zinc-500 text-xs">{{
                            source
                          }}</span>
                          <span
                            v-if="metadata.badge"
                            class="inline-flex items-center rounded-full bg-emerald-500/15 px-2 py-0.5 text-[11px] font-medium text-emerald-300 ring-1 ring-inset ring-emerald-500/30"
                          >
                            {{ metadata.badge }}
                          </span>
                        </RadioGroupLabel>
                        <RadioGroupDescription
                          as="span"
                          class="text-zinc-400 text-xs"
                        >
                          {{ metadata.description }}
                        </RadioGroupDescription>
                        <NuxtLink
                          :href="metadata.docsLink"
                          :external="true"
                          target="_blank"
                          class="mt-2 block w-fit rounded-md bg-blue-600 px-2 py-1 text-center text-xs font-semibold text-white shadow-sm hover:bg-blue-500 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
                        >
                          <i18n-t
                            keypath="library.admin.sources.documentationLink"
                            tag="span"
                            scope="global"
                            class="inline-flex items-center gap-x-1"
                          >
                            <template #arrow>
                              <ArrowTopRightOnSquareIcon class="size-4" />
                            </template>
                          </i18n-t>
                        </NuxtLink>
                      </span>
                    </span>
                    <span
                      :class="[
                        checked ? 'ring-2 ring-blue-600' : '',
                        'pointer-events-none absolute -inset-px rounded-lg',
                      ]"
                      aria-hidden="true"
                    />
                  </div>
                </RadioGroupOption>
              </div>
            </RadioGroup>
          </div>

          <div class="h-[1px] w-full bg-zinc-700 rounded-full" />
          <component
            :is="optionUIs[currentSourceOption]"
            v-model="sourceConfig"
          />

          <input type="submit" class="hidden" />
        </form>

        <div
          v-if="
            modalError && (!isManagedSource || activeSourceTab === 'settings')
          "
          class="mt-3 rounded-md bg-red-600/10 p-4"
        >
          <div class="flex">
            <div class="flex-shrink-0">
              <XCircleIcon class="h-5 w-5 text-red-600" aria-hidden="true" />
            </div>
            <div class="ml-3">
              <h3 class="text-sm font-medium text-red-600">
                {{ modalError }}
              </h3>
            </div>
          </div>
        </div>
      </template>

      <template #buttons="{ close }">
        <LoadingButton
          v-if="!isManagedSource || activeSourceTab === 'settings'"
          :loading="modalLoading"
          :disabled="modalLoading"
          class="w-full sm:w-fit"
          @click="() => performActionSource_wrapper()"
        >
          {{ createMode ? $t("common.create") : $t("common.save") }}
        </LoadingButton>
        <button
          ref="cancelButtonRef"
          type="button"
          :disabled="modalLoading"
          class="mt-3 inline-flex w-full justify-center rounded-md bg-zinc-800 px-3 py-2 text-sm font-semibold text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-800 hover:bg-zinc-900 sm:mt-0 sm:w-auto"
          @click="
            () => {
              close();
            }
          "
        >
          {{
            isManagedSource && activeSourceTab === "maintenance"
              ? $t("casMaintenance.close")
              : $t("cancel")
          }}
        </button>
      </template>
    </ModalTemplate>

    <ModalConfirmTypedDelete
      :model-value="!!pendingRemoveSource"
      :title="$t('library.admin.sources.removeTitle')"
      :expected-text="pendingRemoveSource?.name ?? ''"
      :confirm-label="removeSourceConfirmLabel"
      :loading="removeSourceLoading"
      :error="removeSourceError"
      @update:model-value="
        (open) => {
          if (!open) closeRemoveSourceModal();
        }
      "
      @confirm="confirmRemoveSource"
    >
      <template v-if="pendingRemoveSource">
        <p v-if="isPendingRemoveCas">
          {{
            $t("library.admin.sources.removeCasDetachDesc", [
              pendingRemoveSource.name,
            ])
          }}
        </p>
        <p v-else>
          {{
            $t("library.admin.sources.removeDesc", [pendingRemoveSource.name])
          }}
        </p>
        <p class="font-semibold text-red-400">
          {{ $t("common.cannotUndo") }}
        </p>

        <div
          v-if="isPendingRemoveCas"
          :class="[
            'rounded-md border p-3 space-y-1.5 transition-colors',
            deletePoolFiles
              ? 'border-red-500/70 bg-red-950/40'
              : 'border-zinc-700 bg-zinc-800/60',
          ]"
        >
          <label
            :class="[
              'flex items-start gap-2.5 text-sm font-medium',
              pendingRemoveSource.casPoolShared
                ? 'cursor-not-allowed text-zinc-400'
                : 'cursor-pointer text-zinc-100',
            ]"
          >
            <input
              v-model="deletePoolFiles"
              type="checkbox"
              :disabled="
                removeSourceLoading || !!pendingRemoveSource.casPoolShared
              "
              class="mt-0.5 size-4 rounded border-zinc-600 bg-zinc-950 text-red-600 focus:ring-red-500 disabled:opacity-50"
            />
            <span>
              {{ $t("library.admin.sources.removeCasDeleteFilesLabel") }}
            </span>
          </label>
          <p
            v-if="pendingRemoveSource.casPoolShared"
            class="pl-6 text-xs text-amber-300"
          >
            {{ $t("library.admin.sources.removeCasDeleteFilesShared") }}
          </p>
          <p
            v-else-if="deletePoolFiles"
            class="pl-6 text-xs font-semibold text-red-300"
          >
            {{ $t("library.admin.sources.removeCasDeleteFilesWarn") }}
          </p>
          <p v-else class="pl-6 text-xs text-zinc-400">
            {{ $t("library.admin.sources.removeCasDeleteFilesHint") }}
          </p>
        </div>
      </template>
    </ModalConfirmTypedDelete>
  </div>
</template>

<script setup lang="ts">
/**
 * I did something a little cursed for this
 * To avoid making a separate modal for saving, we
 * instead set the index of the source we want to edit
 * and there's a bunch of checks everywhere to switch
 * between 'create' and 'edit'
 */

import {
  DropLogo,
  SourceOptionsCas,
  SourceOptionsFilesystem,
  SourceOptionsFlatFilesystem,
} from "#components";
import {
  DialogTitle,
  RadioGroup,
  RadioGroupDescription,
  RadioGroupLabel,
  RadioGroupOption,
} from "@headlessui/vue";
import {
  XCircleIcon,
  ArrowTopRightOnSquareIcon,
} from "@heroicons/vue/20/solid";
import {
  BackwardIcon,
  CircleStackIcon,
  CubeTransparentIcon,
} from "@heroicons/vue/24/outline";
import { FetchError } from "ofetch";
import type { Component } from "vue";
import { libraryManagementTarget } from "~/utils/library-management";
import type { LibraryBackend } from "~/prisma/client/enums";
import type { WorkingLibrarySource } from "~/server/api/v1/admin/library/sources/index.get";

definePageMeta({
  layout: "admin",
});

useHead({
  title: "Library Sources",
});

const { t } = useI18n();
const { trackDeletion } = useCasDeletions();

// Optional token for setup wizard
const { token = undefined } = defineProps<{ token?: string }>();

const headers = token ? { Authorization: token } : undefined;

const sources = ref(
  await $dropFetch<WorkingLibrarySource[]>("/api/v1/admin/library/sources", {
    headers,
  }),
);

const editIndex = ref<undefined | number>(undefined);
const createMode = computed(() => editIndex.value === undefined);

const actionSourceOpen = ref(false);
const currentSourceOption = ref<LibraryBackend>("Filesystem");
const route = useRoute();
const router = useRouter();
const activeSourceTab = ref<"settings" | "maintenance">("settings");
const sourceTabButtons = reactive<Record<string, HTMLButtonElement | null>>({});
function focusSourceTab(tab: "settings" | "maintenance") {
  activeSourceTab.value = tab;
  void nextTick(() => sourceTabButtons[tab]?.focus());
}
const currentSource = computed(() =>
  editIndex.value === undefined ? undefined : sources.value[editIndex.value],
);
const isManagedSource = computed(
  () =>
    !token &&
    currentSource.value?.backend === "SharedContentAddressableStorage",
);
const sourceTabs = computed(() => [
  { id: "settings" as const, label: t("casMaintenance.settings") },
  { id: "maintenance" as const, label: t("casMaintenance.maintenance") },
]);
function startCreate() {
  editIndex.value = undefined;
  sourceName.value = "";
  sourceConfig.value = {};
  currentSourceOption.value = "Filesystem";
  modalError.value = undefined;
  activeSourceTab.value = "settings";
  actionSourceOpen.value = true;
}
function manage(index: number) {
  const source = sources.value[index];
  if (!source || source.backend !== "SharedContentAddressableStorage") return;
  if (!actionSourceOpen.value || currentSource.value?.id !== source.id)
    edit(index);
  activeSourceTab.value = "maintenance";
  void router.replace({
    query: { ...route.query, manage: source.id },
    hash: "",
  });
}

const sourceName = ref("");
const sourceConfig = ref<object>({});

const modalError = ref<undefined | string>();
const modalLoading = ref(false);

watch(
  () =>
    [
      libraryManagementTarget(route.query.manage, route.hash),
      sources.value.length,
    ] as const,
  ([id]) => {
    if (!id) return;
    const index = sources.value.findIndex(
      (source) =>
        source.id === id &&
        source.backend === "SharedContentAddressableStorage",
    );
    if (
      index >= 0 &&
      (!actionSourceOpen.value || currentSource.value?.id !== id)
    ) {
      edit(index);
      activeSourceTab.value = "maintenance";
    }
  },
  { immediate: true },
);
watch(actionSourceOpen, (open) => {
  if (open || !libraryManagementTarget(route.query.manage, route.hash)) return;
  const { manage: _manage, ...query } = route.query;
  void router.replace({
    query,
    hash: route.hash.startsWith("#cas-") ? "" : route.hash,
  });
});

const optionUIs: { [key in LibraryBackend]: Component } = {
  Filesystem: SourceOptionsFilesystem,
  FlatFilesystem: SourceOptionsFlatFilesystem,
  ContentAddressableStorage: SourceOptionsCas,
  SharedContentAddressableStorage: SourceOptionsCas,
};
const optionsMetadata: {
  [key in LibraryBackend]: {
    title: string;
    description: string;
    docsLink: string;
    icon: Component;
    badge?: string;
  };
} = {
  Filesystem: {
    title: t("library.admin.sources.fsTitle"),
    description: t("library.admin.sources.fsDesc"),
    docsLink: "https://droposs.org/docs/reference/library-sources#drop-style",
    icon: DropLogo,
  },
  FlatFilesystem: {
    title: t("library.admin.sources.fsFlatTitle"),
    description: t("library.admin.sources.fsFlatDesc"),
    docsLink:
      "https://droposs.org/docs/reference/library-sources#compatibility-flat-style",
    icon: BackwardIcon,
  },
  ContentAddressableStorage: {
    title: "Per-Game CAS",
    badge: "Recommended",
    description:
      "Keeps each game in its own self-contained folder while saving disk space across that game's updates and versions. Best default for most libraries: fast imports and maintenance, and easy to move, back up, or delete individual games.",
    docsLink: "https://droposs.org/docs/reference/library-sources",
    icon: CubeTransparentIcon,
  },
  SharedContentAddressableStorage: {
    title: "Shared CAS",
    description:
      "Stores all games in this library in one shared space so identical files across different games are only saved once. Best for closely related games, remasters, or regional versions — avoid putting unrelated games here, as imports, checks, and cleanup slow down as the shared library grows.",
    docsLink: "https://droposs.org/docs/reference/library-sources",
    icon: CircleStackIcon,
  },
};
const optionsMetadataIter = Object.entries(optionsMetadata);

async function performActionSource() {
  const createMode = editIndex.value === undefined;

  const source = await $dropFetch<WorkingLibrarySource>(
    "/api/v1/admin/library/sources",
    {
      body: {
        id: createMode ? undefined : sources.value[editIndex.value!].id,
        name: sourceName.value,
        backend: createMode ? currentSourceOption.value : undefined,
        options: sourceConfig.value,
      },
      method: createMode ? "POST" : "PATCH",
      headers,
    },
  );
  if (createMode) {
    sources.value.push(source);
  } else {
    sources.value[editIndex.value!] = source;
  }
}

function performActionSource_wrapper() {
  modalError.value = undefined;
  modalLoading.value = true;
  performActionSource()
    .then(() => {
      actionSourceOpen.value = false;
      sourceConfig.value = {};
      sourceName.value = "";
    })
    .catch((e) => {
      if (e instanceof FetchError) {
        modalError.value = e.statusMessage ?? e.message;
      } else {
        modalError.value = e as string;
      }
    })
    .finally(() => {
      modalLoading.value = false;
    });
}

function edit(index: number) {
  const source = sources.value[index];
  if (!source) return;

  sourceName.value = source.name;
  sourceConfig.value = structuredClone(toRaw(source.options ?? {})) as object;
  currentSourceOption.value = source.backend;
  activeSourceTab.value = "settings";
  modalError.value = undefined;

  editIndex.value = index;
  actionSourceOpen.value = true;
}

const pendingRemoveSource = ref<WorkingLibrarySource | undefined>();
const deletePoolFiles = ref(false);
const removeSourceLoading = ref(false);
const removeSourceError = ref<string | undefined>();

const isPendingRemoveCas = computed(
  () =>
    pendingRemoveSource.value?.backend === "ContentAddressableStorage" ||
    pendingRemoveSource.value?.backend === "SharedContentAddressableStorage",
);

const removeSourceConfirmLabel = computed(() => {
  if (!isPendingRemoveCas.value) return t("library.admin.sources.removeButton");
  return deletePoolFiles.value
    ? t("library.admin.sources.removeCasDeleteButton")
    : t("library.admin.sources.removeCasDetachButton");
});

function closeRemoveSourceModal() {
  pendingRemoveSource.value = undefined;
  deletePoolFiles.value = false;
}

function deleteSource(index: number) {
  const source = sources.value[index];
  if (!source) return;

  deletePoolFiles.value = false;
  removeSourceError.value = undefined;
  pendingRemoveSource.value = source;
}

async function confirmRemoveSource() {
  const source = pendingRemoveSource.value;
  if (!source || removeSourceLoading.value) return;

  removeSourceLoading.value = true;
  removeSourceError.value = undefined;

  try {
    const res = await $dropFetch<{
      taskId?: string;
      libraryName?: string;
      baseDir?: string;
    }>("/api/v1/admin/library/sources", {
      method: "DELETE",
      body: {
        id: source.id,
        ...(isPendingRemoveCas.value
          ? { deleteFiles: deletePoolFiles.value }
          : {}),
      },
      headers,
    });

    if (res?.taskId) {
      trackDeletion({
        taskId: res.taskId,
        libraryName: res.libraryName ?? source.name,
        baseDir: res.baseDir ?? "",
      });
    }

    const currentIndex = sources.value.findIndex((s) => s.id === source.id);
    if (currentIndex !== -1) sources.value.splice(currentIndex, 1);
    closeRemoveSourceModal();
  } catch (e) {
    removeSourceError.value = t("errors.library.source.delete.desc", [
      // @ts-expect-error attempt to display statusMessage on error
      e?.data?.message ?? e?.statusMessage ?? t("errors.unknown"),
    ]);
  } finally {
    removeSourceLoading.value = false;
  }
}
</script>
