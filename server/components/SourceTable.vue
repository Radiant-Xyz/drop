<template>
  <div class="-mx-4 -my-2 overflow-x-auto sm:-mx-6 lg:-mx-8">
    <div class="inline-block min-w-full py-2 align-middle sm:px-6 lg:px-8">
      <table class="min-w-full divide-y divide-zinc-700">
        <thead>
          <tr>
            <th
              scope="col"
              class="py-3.5 pl-4 pr-3 text-left text-sm font-semibold text-zinc-100 sm:pl-3"
            >
              {{ $t("common.name") }}
            </th>
            <th
              scope="col"
              class="px-3 py-3.5 text-left text-sm font-semibold text-zinc-100"
            >
              {{ $t("type") }}
            </th>
            <th
              scope="col"
              class="px-3 py-3.5 text-left text-sm font-semibold text-zinc-100"
            >
              {{ $t("library.admin.sources.working") }}
            </th>
            <th
              scope="col"
              class="px-3 py-3.5 text-left text-sm font-semibold text-zinc-100"
            >
              {{ $t("options") }}
            </th>
            <th
              v-if="hasCasSources"
              scope="col"
              class="px-3 py-3.5 text-left text-sm font-semibold text-zinc-100"
            >
              {{ $t("casStorage.sizeOnDisk") }}
            </th>
            <th
              scope="col"
              class="px-3 py-3.5 text-left text-sm font-semibold text-zinc-100"
            >
              {{ $t("library.admin.sources.totalSpace") }}
            </th>
            <th
              scope="col"
              class="px-3 py-3.5 text-left text-sm font-semibold text-zinc-100"
            >
              {{ $t("library.admin.sources.freeSpace") }}
            </th>
            <th
              scope="col"
              class="px-3 py-3.5 text-left text-sm font-semibold text-zinc-100"
            >
              {{ $t("library.admin.sources.utilizationPercentage") }}
            </th>
            <th
              v-if="editSource || deleteSource || manageSource"
              scope="col"
              class="relative py-3.5 pl-3 pr-4 sm:pr-3"
            >
              <span class="sr-only">{{ $t("actions") }}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(source, sourceIdx) in sources" :key="source.id">
            <td
              class="whitespace-nowrap py-4 pl-4 pr-3 text-sm font-medium text-zinc-100 sm:pl-3"
            >
              {{ source.name }}
            </td>
            <td
              class="whitespace-nowrap px-3 py-4 text-sm text-zinc-400 flex gap-x-1 items-center"
            >
              <component
                :is="optionsMetadata[source.backend].icon"
                class="size-5 text-zinc-400"
              />
              {{ optionsMetadata[source.backend].title }}
            </td>
            <td class="whitespace-nowrap px-3 py-4 text-sm text-zinc-400">
              <CheckIcon v-if="source.working" class="size-5 text-green-500" />
              <XMarkIcon v-else class="size-5 text-red-500" />
            </td>
            <td class="whitespace-nowrap px-3 py-4 text-sm text-zinc-400">
              {{ source.options }}
            </td>
            <td
              v-if="hasCasSources"
              class="whitespace-nowrap px-3 py-4 text-sm text-zinc-400"
            >
              <CasLibraryStorageSize
                v-if="measureCasStorage && isCasSource(source)"
                :library="source"
              />
              <span v-else>{{ $t("casStorage.noMeasurement") }}</span>
            </td>
            <td class="whitespace-nowrap px-3 py-4 text-sm text-zinc-400">
              {{ source.fsStats && formatBytes(source.fsStats.totalSpace) }}
            </td>
            <td class="whitespace-nowrap px-3 py-4 text-sm text-zinc-400">
              {{ source.fsStats && formatBytes(source.fsStats.freeSpace) }}
            </td>
            <td
              class="align-middle flex flex-cols-5 whitespace-nowrap px-3 py-4 text-sm text-zinc-400"
            >
              <div class="flex-auto content-right">
                <ProgressBar
                  v-if="source.fsStats"
                  :percentage="
                    getPercentage(
                      source.fsStats.totalSpace - source.fsStats.freeSpace,
                      source.fsStats.totalSpace,
                    )
                  "
                  :color="
                    getBarColor(
                      getPercentage(
                        source.fsStats.totalSpace - source.fsStats.freeSpace,
                        source.fsStats.totalSpace,
                      ),
                    )
                  "
                  background-color="slate"
                />
              </div>
            </td>
            <td
              v-if="editSource || deleteSource || manageSource"
              class="relative whitespace-nowrap py-4 pl-3 pr-3 text-right text-sm font-medium space-x-2"
            >
              <button
                v-if="
                  manageSource &&
                  source.backend === 'SharedContentAddressableStorage'
                "
                type="button"
                class="text-blue-500 hover:text-blue-400"
                @click="manageSource(sourceIdx)"
              >
                {{ $t("casMaintenance.manage")
                }}<span class="sr-only">{{
                  $t("chars.srComma", [source.name])
                }}</span>
              </button>
              <button
                v-if="
                  editSource &&
                  !(
                    manageSource &&
                    source.backend === 'SharedContentAddressableStorage'
                  )
                "
                class="text-blue-500 hover:text-blue-400"
                @click="() => editSource(sourceIdx)"
              >
                {{ $t("common.edit") }}
                <span class="sr-only">
                  {{ $t("chars.srComma", [source.name]) }}
                </span>
              </button>

              <button
                v-if="deleteSource"
                class="text-red-500 hover:text-red-400"
                @click="() => deleteSource(sourceIdx)"
              >
                {{ $t("common.delete") }}
                <span class="sr-only">
                  {{ $t("chars.srComma", [source.name]) }}
                </span>
              </button>
            </td>
          </tr>
        </tbody>
      </table>
      <p v-if="hasCasSources" class="mt-2 text-xs text-zinc-500">
        {{ $t("casStorage.help") }}
      </p>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { WorkingLibrarySource } from "~/server/api/v1/admin/library/sources/index.get";
import type { LibraryBackend } from "~/prisma/client/enums";
import {
  BackwardIcon,
  CheckIcon,
  CircleStackIcon,
  CubeTransparentIcon,
  XMarkIcon,
} from "@heroicons/vue/24/outline";
import { DropLogo } from "#components";
import { formatBytes } from "~/server/internal/utils/files";
import { getBarColor } from "~/utils/colors";
import { getPercentage } from "~/utils/utils";

const {
  sources,
  measureCasStorage = true,
  deleteSource = undefined,
  editSource = undefined,
  manageSource = undefined,
} = defineProps<{
  sources: WorkingLibrarySource[];
  summaryMode?: boolean;
  measureCasStorage?: boolean;
  deleteSource?: (id: number) => void;
  editSource?: (id: number) => void;
  manageSource?: (id: number) => void;
}>();

function isCasSource(source: WorkingLibrarySource) {
  return (
    source.backend === "ContentAddressableStorage" ||
    source.backend === "SharedContentAddressableStorage"
  );
}
const hasCasSources = computed(() => sources.some(isCasSource));

const { t } = useI18n();

const optionsMetadata: {
  [key in LibraryBackend]: {
    title: string;
    description: string;
    docsLink: string;
    icon: Component;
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
</script>
