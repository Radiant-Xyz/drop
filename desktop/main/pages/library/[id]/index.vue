<template>
  <div
    class="mx-auto w-full relative flex flex-col justify-center pt-72 overflow-hidden"
  >
    <div class="absolute inset-0 z-0">
      <img
        :src="bannerUrl"
        class="w-full h-[24rem] object-cover blur-sm scale-105"
      />
      <div
        class="absolute inset-0 bg-gradient-to-t from-zinc-900 via-zinc-900/80 to-transparent opacity-90"
      />
      <div
        class="absolute inset-0 bg-gradient-to-r from-zinc-900/95 via-zinc-900/80 to-transparent opacity-90"
      />
    </div>

    <div class="relative z-10">
      <div class="px-8">
        <h1
          class="text-5xl text-zinc-100 font-bold font-display drop-shadow-lg"
        >
          {{ game.mName }}
        </h1>
        <p v-if="game.playtime[0]" class="mt-2 text-sm text-zinc-300">
          Playtime: {{ formatPlaytime(game.playtime[0].seconds) }}
        </p>
        <div
          class="relative"
          v-if="
            effectiveStatus.type === 'Installed' &&
            effectiveStatus.install_type.type !=
              InstalledType.PartiallyInstalled
          "
        >
          <div
            v-if="
              isCasGame
                ? casState?.installed?.refKind !== 'track' ||
                  !version?.userConfiguration?.enableUpdates
                : !version?.userConfiguration?.enableUpdates
            "
            class="absolute mt-1 inline-flex items-center gap-x-1 text-xs text-zinc-400"
          >
            {{
              isCasGame && casState?.installed
                ? `Version pinned (${casState.installed.refName})`
                : "Version pinned"
            }}
            <svg
              class="size-3 text-blue-600"
              viewBox="0 0 24 24"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M19.1835 7.80516L16.2188 4.83755C14.1921 2.8089 13.1788 1.79457 12.0904 2.03468C11.0021 2.2748 10.5086 3.62155 9.5217 6.31506L8.85373 8.1381C8.59063 8.85617 8.45908 9.2152 8.22239 9.49292C8.11619 9.61754 7.99536 9.72887 7.86251 9.82451C7.56644 10.0377 7.19811 10.1392 6.46145 10.3423C4.80107 10.8 3.97088 11.0289 3.65804 11.5721C3.5228 11.8069 3.45242 12.0735 3.45413 12.3446C3.45809 12.9715 4.06698 13.581 5.28476 14.8L6.69935 16.2163L2.22345 20.6964C1.92552 20.9946 1.92552 21.4782 2.22345 21.7764C2.52138 22.0746 3.00443 22.0746 3.30236 21.7764L7.77841 17.2961L9.24441 18.7635C10.4699 19.9902 11.0827 20.6036 11.7134 20.6045C11.9792 20.6049 12.2404 20.5358 12.4713 20.4041C13.0192 20.0914 13.2493 19.2551 13.7095 17.5825C13.9119 16.8472 14.013 16.4795 14.2254 16.1835C14.3184 16.054 14.4262 15.9358 14.5468 15.8314C14.8221 15.593 15.1788 15.459 15.8922 15.191L17.7362 14.4981C20.4 13.4973 21.7319 12.9969 21.9667 11.9115C22.2014 10.826 21.1954 9.81905 19.1835 7.80516Z"
                fill="currentColor"
              />
            </svg>
          </div>
          <div
            v-else-if="!effectiveStatus.update_available"
            class="absolute mt-1 inline-flex items-center gap-x-1 text-xs text-zinc-400"
          >
            {{
              isCasGame && casState?.installed
                ? `Up to date (${casState.installed.refName})`
                : "Up to date"
            }}
            <CheckCircleIcon class="size-3 text-green-600" />
          </div>
          <div
            v-else-if="effectiveStatus.update_available"
            class="absolute mt-1 inline-flex items-center gap-x-1 text-xs text-zinc-400"
          >
            {{
              isCasGame && casState?.installed
                ? `Update available (${casState.installed.refName})`
                : "Update available"
            }}
            <ArrowDownTrayIcon class="size-3 text-blue-600" />
          </div>
        </div>

        <div class="mt-8 flex flex-row gap-x-4 items-stretch">
          <!-- Do not add scale animations to this: https://stackoverflow.com/a/35683068 -->
          <GameStatusButton
            @install="() => installFlow()"
            @launch="() => launch()"
            @queue="() => queue()"
            @uninstall="() => uninstall()"
            @kill="() => kill()"
            @options="() => (configureModalOpen = true)"
            @resume="() => resumeDownload()"
            :status="effectiveStatus"
          />
          <button
            v-if="
              effectiveStatus.type === 'Installed' &&
              effectiveStatus.update_available
            "
            :disabled="casCheckingConflicts"
            class="transition-transform duration-300 hover:scale-105 active:scale-95 disabled:opacity-60 disabled:cursor-wait inline-flex gap-x-2 items-center rounded-md bg-blue-600 px-6 font-semibold text-white shadow-xl backdrop-blur-sm hover:bg-blue-700 uppercase font-display"
            @click="() => (isCasGame ? updateCasTrack() : installFlow())"
          >
            {{ casCheckingConflicts ? "Checking..." : "Update" }}
            <ArrowDownTrayIcon class="size-5" />
          </button>
          <NuxtLink
            class="transition-transform duration-300 hover:scale-105 active:scale-95 inline-flex items-center rounded-md bg-zinc-800/50 px-6 font-semibold text-white shadow-xl backdrop-blur-sm hover:bg-zinc-800/80 uppercase font-display"
            :to="{
              path: '/store',
              query: {
                gameId: game.id,
              },
            }"
          >
            <BuildingStorefrontIcon class="mr-2 size-5" aria-hidden="true" />
            Store
          </NuxtLink>
        </div>
      </div>

      <!-- Main content -->
      <div class="mt-8 w-full bg-zinc-900 px-8">
        <div class="grid grid-cols-[2fr,1fr] gap-8">
          <div class="space-y-6">
            <div
              v-if="isCasGame && casState?.lastError"
              class="rounded-xl border border-red-700/70 bg-red-950/40 px-4 py-3 text-sm text-red-200"
            >
              Last download error: {{ casState.lastError }}
            </div>
            <p
              v-if="isCasGame && casState?.playerBackupsAvailable"
              class="rounded-xl bg-zinc-800/50 px-4 py-3 text-sm text-zinc-300"
            >
              Locally modified files were preserved in .drop-cas-backups inside
              this game's folder. Copy any backups you want to keep before
              uninstalling.
            </p>
            <div class="bg-zinc-800/50 rounded-xl p-6 backdrop-blur-sm">
              <div
                v-html="htmlDescription"
                class="prose prose-invert prose-blue overflow-y-auto custom-scrollbar max-w-none"
              ></div>
            </div>
          </div>

          <div class="space-y-6">
            <div class="bg-zinc-800/50 rounded-xl p-6 backdrop-blur-sm">
              <h2 class="text-xl font-display font-semibold text-zinc-100 mb-4">
                Game Images
              </h2>
              <div class="relative">
                <div v-if="game.mImageCarouselObjectIds.length > 0">
                  <div
                    class="relative aspect-video rounded-lg overflow-hidden cursor-pointer group"
                  >
                    <div
                      class="absolute inset-0"
                      @click="
                        fullscreenImage =
                          game.mImageCarouselObjectIds[currentImageIndex] ?? null
                      "
                    >
                      <TransitionGroup name="slide" tag="div" class="h-full">
                        <img
                          v-for="(url, index) in game.mImageCarouselObjectIds"
                          :key="index"
                          :src="useObject(url)"
                          class="absolute inset-0 w-full h-full object-cover"
                          v-show="index === currentImageIndex"
                        />
                      </TransitionGroup>
                    </div>

                    <div
                      class="absolute inset-0 flex items-center justify-between px-4 opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
                    >
                      <div class="pointer-events-auto">
                        <button
                          v-if="game.mImageCarouselObjectIds.length > 1"
                          @click.stop="previousImage()"
                          class="p-2 rounded-full bg-zinc-900/50 text-zinc-100 hover:bg-zinc-900/80 transition-all duration-300 hover:scale-110"
                        >
                          <ChevronLeftIcon class="size-5" />
                        </button>
                      </div>
                      <div class="pointer-events-auto">
                        <button
                          v-if="game.mImageCarouselObjectIds.length > 1"
                          @click.stop="nextImage()"
                          class="p-2 rounded-full bg-zinc-900/50 text-zinc-100 hover:bg-zinc-900/80 transition-all duration-300 hover:scale-110"
                        >
                          <ChevronRightIcon class="size-5" />
                        </button>
                      </div>
                    </div>

                    <div
                      class="absolute inset-0 bg-gradient-to-t from-black/50 to-transparent opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
                    />
                    <div
                      class="absolute bottom-4 right-4 flex items-center gap-x-2 text-white opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none"
                    >
                      <ArrowsPointingOutIcon class="size-5" />
                      <span class="text-sm font-medium">View Fullscreen</span>
                    </div>
                  </div>

                  <div
                    class="absolute -bottom-2 left-1/2 -translate-x-1/2 flex gap-x-2"
                  >
                    <button
                      v-for="(_, index) in game.mImageCarouselObjectIds"
                      :key="index"
                      @click.stop="currentImageIndex = index"
                      class="w-1.5 h-1.5 rounded-full transition-all"
                      :class="[
                        currentImageIndex === index
                          ? 'bg-zinc-100 scale-125'
                          : 'bg-zinc-600 hover:bg-zinc-500',
                      ]"
                    />
                  </div>
                </div>

                <div
                  v-else
                  class="aspect-video rounded-lg overflow-hidden bg-zinc-900/50 flex flex-col items-center justify-center text-center px-4"
                >
                  <PhotoIcon class="size-12 text-zinc-500 mb-2" />
                  <p class="text-zinc-400 font-medium">No images available</p>
                  <p class="text-zinc-500 text-sm">
                    Game screenshots will appear here when available
                  </p>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>

  <ModalTemplate v-model="installFlowOpen">
    <template #default>
      <div class="sm:flex sm:items-start">
        <div class="mt-3 text-center sm:mt-0 sm:text-left">
          <h3 class="text-base font-semibold text-zinc-100">
            Install {{ game.mName }}?
          </h3>
          <div class="mt-2">
            <p class="text-sm text-zinc-400">
              Drop will add {{ game.mName }} to the queue to be downloaded.
              While downloading, Drop may use up a large amount of resources,
              particularly network bandwidth and CPU utilisation.
            </p>
          </div>
        </div>
      </div>

      <div class="space-y-6">
        <!-- Unified CAS Version Selector (when game uses CAS) -->
        <div v-if="isCasGame && casVersionOptions.length > 0">
          <Listbox as="div" v-model="selectedCasOptionIdx">
            <ListboxLabel class="block text-sm/6 font-medium text-zinc-100"
              >Version / Release Track</ListboxLabel
            >
            <div class="relative mt-2">
              <ListboxButton
                class="relative w-full cursor-default rounded-md bg-zinc-800 py-1.5 pl-3 pr-10 text-left text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-700 focus:outline-none focus:ring-2 focus:ring-blue-600 sm:text-sm/6"
              >
                <span class="block truncate">{{
                  casVersionOptions[selectedCasOptionIdx]?.label ??
                  "Select version"
                }}</span>
                <span
                  class="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2"
                >
                  <ChevronUpDownIcon
                    class="h-5 w-5 text-gray-400"
                    aria-hidden="true"
                  />
                </span>
              </ListboxButton>

              <div
                class="mt-3 rounded-md bg-blue-500/10 p-2 outline outline-blue-500/20"
              >
                <div class="flex">
                  <div class="shrink-0">
                    <InformationCircleIcon
                      class="size-4 text-blue-400"
                      aria-hidden="true"
                    />
                  </div>
                  <div class="ml-2 flex-1">
                    <p class="text-xs text-blue-300">
                      <template
                        v-if="
                          casVersionOptions[selectedCasOptionIdx]?.refKind ===
                          'track'
                        "
                      >
                        <template
                          v-if="
                            casState?.installed &&
                            (casState.installed.refKind !== 'track' ||
                              !version?.userConfiguration?.enableUpdates)
                          "
                        >
                          Switching to track "{{
                            casVersionOptions[selectedCasOptionIdx]?.refName
                          }}" will re-enable automatic update checks and notify
                          you when a new build is released on this track. Only
                          changed chunks are downloaded.
                        </template>
                        <template v-else>
                          Following track "{{
                            casVersionOptions[selectedCasOptionIdx]?.refName
                          }}" will automatically check for updates and notify
                          you when a new build is released on this track. Only
                          changed chunks are downloaded.
                        </template>
                      </template>
                      <template v-else>
                        This game will be pinned to "{{
                          casVersionOptions[selectedCasOptionIdx]?.refName
                        }}" with automatic update checks disabled. You can
                        switch to a release track at any time with incremental
                        patching.
                      </template>
                    </p>
                  </div>
                </div>
              </div>

              <transition
                leave-active-class="transition ease-in duration-100"
                leave-from-class="opacity-100"
                leave-to-class="opacity-0"
              >
                <ListboxOptions
                  class="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-md bg-zinc-900 py-1 text-base shadow-lg ring-1 ring-black ring-opacity-5 focus:outline-none sm:text-sm"
                >
                  <ListboxOption
                    as="template"
                    v-for="(opt, idx) in casVersionOptions"
                    :key="opt.key"
                    :value="idx"
                    v-slot="{ active, selected }"
                  >
                    <li
                      :class="[
                        active ? 'bg-blue-600 text-white' : 'text-zinc-300',
                        'relative cursor-default select-none py-2 pl-3 pr-9',
                      ]"
                    >
                      <span
                        :class="[
                          selected
                            ? 'font-semibold text-zinc-100'
                            : 'font-normal',
                          'block truncate',
                        ]"
                        >{{ opt.label }}</span
                      >
                      <span
                        v-if="selected"
                        :class="[
                          active ? 'text-white' : 'text-blue-600',
                          'absolute inset-y-0 right-0 flex items-center pr-4',
                        ]"
                      >
                        <CheckIcon class="h-5 w-5" aria-hidden="true" />
                      </span>
                    </li>
                  </ListboxOption>
                </ListboxOptions>
              </transition>
            </div>
          </Listbox>
        </div>

        <!-- Legacy v2 Version Selector -->
        <div
          v-else-if="!isCasGame && versionOptions && versionOptions.length > 0"
        >
          <Listbox as="div" v-model="installVersionIndex">
            <ListboxLabel class="block text-sm/6 font-medium text-zinc-100"
              >Version</ListboxLabel
            >
            <div class="relative mt-2">
              <ListboxButton
                class="relative w-full cursor-default rounded-md bg-zinc-800 py-1.5 pl-3 pr-10 text-left text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-700 focus:outline-none focus:ring-2 focus:ring-blue-600 sm:text-sm/6"
              >
                <span class="block truncate">{{
                  formatVersionOptionText(installVersionIndex)
                }}</span>
                <span
                  class="pointer-events-none absolute inset-y-0 right-0 flex items-center pr-2"
                >
                  <ChevronUpDownIcon
                    class="h-5 w-5 text-gray-400"
                    aria-hidden="true"
                  />
                </span>
              </ListboxButton>

              <div
                v-if="installVersionIndex == -1"
                class="mt-3 rounded-md bg-blue-500/10 p-2 outline outline-blue-500/20"
              >
                <div class="flex">
                  <div class="shrink-0">
                    <InformationCircleIcon
                      class="size-4 text-blue-400"
                      aria-hidden="true"
                    />
                  </div>
                  <div class="ml-2 flex-1 md:flex md:justify-between">
                    <p class="text-xs text-blue-300">
                      "Latest" will notify you when there is a new version
                      available. Choose another version to pin this game's
                      version.
                    </p>
                  </div>
                </div>
              </div>
              <div
                v-else
                class="mt-3 rounded-md bg-blue-500/10 p-2 outline outline-blue-500/20"
              >
                <div class="flex">
                  <div class="shrink-0">
                    <InformationCircleIcon
                      class="size-4 text-blue-400"
                      aria-hidden="true"
                    />
                  </div>
                  <div class="ml-2 flex-1 md:flex md:justify-between">
                    <p class="text-xs text-blue-300">
                      This game will be pinned to "{{
                        currentVersionOption?.displayName ||
                        currentVersionOption?.versionPath
                      }}"
                    </p>
                  </div>
                </div>
              </div>

              <transition
                leave-active-class="transition ease-in duration-100"
                leave-from-class="opacity-100"
                leave-to-class="opacity-0"
              >
                <ListboxOptions
                  class="absolute z-10 mt-1 max-h-60 w-full overflow-auto rounded-md bg-zinc-900 py-1 text-base shadow-lg ring-1 ring-black ring-opacity-5 focus:outline-none sm:text-sm"
                >
                  <ListboxOption
                    as="template"
                    :value="-1"
                    v-slot="{ active, selected }"
                  >
                    <li
                      :class="[
                        active ? 'bg-blue-600 text-white' : 'text-zinc-300',
                        'relative cursor-default select-none py-2 pl-3 pr-9',
                      ]"
                    >
                      <span
                        :class="[
                          selected
                            ? 'font-semibold text-zinc-100'
                            : 'font-normal',
                          'block truncate',
                        ]"
                        >{{ formatVersionOptionText(-1) }}</span
                      >

                      <span
                        v-if="selected"
                        :class="[
                          active ? 'text-white' : 'text-blue-600',
                          'absolute inset-y-0 right-0 flex items-center pr-4',
                        ]"
                      >
                        <CheckIcon class="h-5 w-5" aria-hidden="true" />
                      </span>
                    </li>
                  </ListboxOption>

                  <ListboxOption
                    as="template"
                    v-for="(version, versionIdx) in versionOptions"
                    :key="version.versionId"
                    :value="versionIdx"
                    v-slot="{ active, selected }"
                  >
                    <li
                      :class="[
                        active ? 'bg-blue-600 text-white' : 'text-zinc-300',
                        'relative cursor-default select-none py-2 pl-3 pr-9',
                      ]"
                    >
                      <span
                        :class="[
                          selected
                            ? 'font-semibold text-zinc-100'
                            : 'font-normal',
                          'block truncate',
                        ]"
                        >{{ formatVersionOptionText(versionIdx) }}</span
                      >

                      <span
                        v-if="selected"
                        :class="[
                          active ? 'text-white' : 'text-blue-600',
                          'absolute inset-y-0 right-0 flex items-center pr-4',
                        ]"
                      >
                        <CheckIcon class="h-5 w-5" aria-hidden="true" />
                      </span>
                    </li>
                  </ListboxOption>
                </ListboxOptions>
              </transition>
            </div>
          </Listbox>
        </div>
        <div
          v-else-if="
            !isCasGame &&
            (versionOptions === null || versionOptions?.length == 0)
          "
          class="mt-1 rounded-md bg-red-600/10 p-4"
        >
          <div class="flex">
            <div class="flex-shrink-0">
              <XCircleIcon class="h-5 w-5 text-red-600" aria-hidden="true" />
            </div>
            <div class="ml-3">
              <h3 class="text-sm font-medium text-red-600">
                There are no supported versions to install. Please contact your
                server admin or try again later.
              </h3>
            </div>
          </div>
        </div>
        <div v-else class="w-full flex items-center justify-center p-4">
          <div role="status">
            <svg
              aria-hidden="true"
              class="w-7 h-7 text-transparent animate-spin fill-white"
              viewBox="0 0 100 101"
              fill="none"
              xmlns="http://www.w3.org/2000/svg"
            >
              <path
                d="M100 50.5908C100 78.2051 77.6142 100.591 50 100.591C22.3858 100.591 0 78.2051 0 50.5908C0 22.9766 22.3858 0.59082 50 0.59082C77.6142 0.59082 100 22.9766 100 50.5908ZM9.08144 50.5908C9.08144 73.1895 27.4013 91.5094 50 91.5094C72.5987 91.5094 90.9186 73.1895 90.9186 50.5908C90.9186 27.9921 72.5987 9.67226 50 9.67226C27.4013 9.67226 9.08144 27.9921 9.08144 50.5908Z"
                fill="currentColor"
              />
              <path
                d="M93.9676 39.0409C96.393 38.4038 97.8624 35.9116 97.0079 33.5539C95.2932 28.8227 92.871 24.3692 89.8167 20.348C85.8452 15.1192 80.8826 10.7238 75.2124 7.41289C69.5422 4.10194 63.2754 1.94025 56.7698 1.05124C51.7666 0.367541 46.6976 0.446843 41.7345 1.27873C39.2613 1.69328 37.813 4.19778 38.4501 6.62326C39.0873 9.04874 41.5694 10.4717 44.0505 10.1071C47.8511 9.54855 51.7191 9.52689 55.5402 10.0491C60.8642 10.7766 65.9928 12.5457 70.6331 15.2552C75.2735 17.9648 79.3347 21.5619 82.5849 25.841C84.9175 28.9121 86.7997 32.2913 88.1811 35.8758C89.083 38.2158 91.5421 39.6781 93.9676 39.0409Z"
                fill="currentFill"
              />
            </svg>
            <span class="sr-only">Loading...</span>
          </div>
        </div>
        <div
          v-if="isCasGame && casState?.installed"
          class="rounded-md bg-zinc-800/60 px-3 py-2 text-xs text-zinc-300"
        >
          Patching existing installation in
          <span class="font-mono text-zinc-100">{{
            casState.installed.installDir
          }}</span>
        </div>
        <div v-else-if="installDirs">
          <InstallDirectorySelector
            :install-dirs="installDirs"
            v-model="installDir"
          />
        </div>
        <div
          v-if="
            currentVersionOption?.requiredContent &&
            currentVersionOption.requiredContent.length > 0
          "
        >
          <div class="border-b border-white/10 py-2">
            <h3 class="text-sm font-semibold text-white">
              Install additional dependencies?
            </h3>
            <p class="mt-1 text-xs text-gray-400">
              This game requires additional content to run. Click the components
              to automatically queue for download.
            </p>
          </div>
          <ul role="list" class="mt-2 divide-y divide-white/5">
            <li
              v-for="content in currentVersionOption.requiredContent"
              :key="content.versionId"
              :class="[
                !installDepsDisabled[content.versionId]
                  ? 'bg-zinc-950 ring-2 ring-zinc-800'
                  : '',
                'rounded-lg relative flex justify-between px-2 py-3',
              ]"
            >
              <div class="flex min-w-0 gap-x-2">
                <img
                  class="size-12 flex-none"
                  :src="useObject(content.iconObjectId)"
                  alt=""
                />
                <div class="min-w-0 flex-auto">
                  <p class="text-sm/6 font-semibold text-white">
                    <button
                      @click="
                        () =>
                          (installDepsDisabled[content.versionId] =
                            !installDepsDisabled[content.versionId])
                      "
                    >
                      <span class="absolute inset-x-0 -top-px bottom-0"></span>
                      {{ content.name }}
                    </button>
                  </p>
                  <p class="mt-1 flex text-xs/5 text-gray-400">
                    {{ content.shortDescription }}
                  </p>
                </div>
              </div>
              <div class="flex shrink-0 items-center gap-x-2">
                <div class="hidden sm:flex sm:flex-col sm:items-end">
                  <p
                    class="inline-flex items-center gap-x-1 text-xs/5 text-gray-400"
                  >
                    {{ formatKilobytes(content.size.installSize / 1024) }}B
                    <ServerIcon class="size-3" />
                  </p>
                </div>
                <CheckIcon
                  v-if="!installDepsDisabled[content.versionId]"
                  class="size-5 flex-none text-green-500"
                  aria-hidden="true"
                />
                <MinusIcon
                  v-else
                  class="size-5 flex-none text-gray-500"
                  aria-hidden="true"
                />
              </div>
            </li>
          </ul>
        </div>
      </div>

      <div v-if="installError" class="mt-1 rounded-md bg-red-600/10 p-4">
        <div class="flex">
          <div class="flex-shrink-0">
            <XCircleIcon class="h-5 w-5 text-red-600" aria-hidden="true" />
          </div>
          <div class="ml-3">
            <h3 class="text-sm font-medium text-red-600">
              {{ installError }}
            </h3>
          </div>
        </div>
      </div>
    </template>
    <template #buttons>
      <LoadingButton
        @click="() => install()"
        :disabled="
          isCasGame
            ? casVersionOptions.length === 0
            : !(versionOptions && versionOptions.length > 0)
        "
        :loading="installLoading"
        type="submit"
        class="ml-2 w-full sm:w-fit"
      >
        {{ isCasGame && casState?.installed ? "Switch / Patch" : "Install" }}
      </LoadingButton>
      <button
        type="button"
        class="mt-3 inline-flex w-full justify-center rounded-md bg-zinc-800 px-3 py-2 text-sm font-semibold text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-700 hover:bg-zinc-900 sm:mt-0 sm:w-auto"
        @click="installFlowOpen = false"
        ref="cancelButtonRef"
      >
        Cancel
      </button>
    </template>
  </ModalTemplate>

  <ModalTemplate :model-value="launchOptionsOpen">
    <template #default>
      <div class="sm:flex sm:items-start">
        <div class="mt-3 text-center sm:mt-0 sm:text-left">
          <h3 class="text-base font-semibold text-zinc-100">
            Launch {{ game.mName }}
          </h3>
          <div class="mt-2">
            <p class="text-sm text-zinc-400">
              The instance admin has configured multiple ways to start this
              game. Select an option to start.
            </p>
          </div>
        </div>
      </div>

      <ol class="space-y-2">
        <li v-for="(launchData, launchIdx) in launchOptions!">
          <button
            class="transition w-full rounded-sm bg-zinc-800 inline-flex items-center text-sm py-2 px-3 gap-x-2 text-zinc-100 hover:text-zinc-300 hover:bg-zinc-700"
            @click="() => launchIndex(launchIdx)"
          >
            <PlayIcon class="size-4" />
            <span>
              {{ launchData.name }}
            </span>
          </button>
        </li>
      </ol>
    </template>
    <template #buttons>
      <button
        type="button"
        class="mt-3 inline-flex w-full justify-center rounded-md bg-zinc-800 px-3 py-2 text-sm font-semibold text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-700 hover:bg-zinc-900 sm:mt-0 sm:w-auto"
        @click="launchOptions = undefined"
        ref="cancelButtonRef"
      >
        Cancel
      </button>
    </template>
  </ModalTemplate>

  <!-- 
  Dear future DecDuck,
  This v-if is necessary for Vue rendering reasons
  (it tries to access the game version for not installed games)
  You have already tried to remove it
  Don't.  
  -->
  <GameOptionsModal
    v-if="
      version &&
      status.type === 'Installed' &&
      (status.install_type.type == InstalledType.Installed ||
        status.install_type.type == InstalledType.SetupRequired)
    "
    v-model="configureModalOpen"
    :game-id="game.id"
    :updates-locked-reason="casUpdatesLockedReason"
  />

  <Transition
    enter="transition ease-out duration-300"
    enter-from="opacity-0"
    enter-to="opacity-100"
    leave="transition ease-in duration-200"
    leave-from="opacity-100"
    leave-to="opacity-0"
  >
    <div
      v-if="fullscreenImage"
      class="fixed inset-0 z-50 bg-black/95 flex items-center justify-center"
      @click="fullscreenImage = null"
    >
      <div
        class="relative w-full h-full flex items-center justify-center"
        @click.stop
      >
        <button
          class="absolute top-4 right-4 p-2 rounded-full bg-zinc-900/50 text-zinc-100 hover:bg-zinc-900 transition-colors"
          @click.stop="fullscreenImage = null"
        >
          <XMarkIcon class="size-6" />
        </button>

        <button
          v-if="game.mImageCarouselObjectIds.length > 1"
          @click.stop="previousImage()"
          class="absolute left-4 p-3 rounded-full bg-zinc-900/50 text-zinc-100 hover:bg-zinc-900 transition-colors"
        >
          <ChevronLeftIcon class="size-6" />
        </button>
        <button
          v-if="game.mImageCarouselObjectIds.length > 1"
          @click.stop="nextImage()"
          class="absolute right-4 p-3 rounded-full bg-zinc-900/50 text-zinc-100 hover:bg-zinc-900 transition-colors"
        >
          <ChevronRightIcon class="size-6" />
        </button>

        <TransitionGroup
          name="slide"
          tag="div"
          class="w-full h-full flex items-center justify-center"
          @click.stop
        >
          <img
            v-for="(url, index) in game.mImageCarouselObjectIds"
            v-show="currentImageIndex === index"
            :key="index"
            :src="useObject(url)"
            class="max-h-[90vh] max-w-[90vw] object-contain"
            :alt="`${game.mName} screenshot ${index + 1}`"
          />
        </TransitionGroup>

        <div
          class="absolute bottom-4 left-1/2 -translate-x-1/2 px-4 py-2 rounded-full bg-zinc-900/50 backdrop-blur-sm"
        >
          <p class="text-zinc-100 text-sm font-medium">
            {{ currentImageIndex + 1 }} /
            {{ game.mImageCarouselObjectIds.length }}
          </p>
        </div>
      </div>
    </div>
  </Transition>

  <DependencyRequiredModal
    v-if="dependencyRequiredModal"
    v-model="dependencyRequiredModal"
  />

  <ModalTemplate v-model="casConflictModalOpen" size-class="sm:max-w-xl">
    <template #default v-if="casConflictPrompt">
      <div class="sm:flex sm:items-start">
        <div
          class="mx-auto flex size-10 shrink-0 items-center justify-center rounded-full bg-amber-500/10 ring-1 ring-amber-500/30 sm:mx-0"
        >
          <ExclamationTriangleIcon
            class="size-5 text-amber-400"
            aria-hidden="true"
          />
        </div>
        <div class="mt-3 w-full min-w-0 flex-1 text-center sm:ml-4 sm:mt-0 sm:text-left">
          <h3
            class="text-base font-semibold text-zinc-100 break-words [overflow-wrap:anywhere]"
          >
            Locally modified files in "{{ casConflictPrompt.gameName }}"
          </h3>
          <p class="mt-2 text-sm text-zinc-400">
            These files on disk differ from the expected game files and will be
            affected by this update:
          </p>

          <div
            class="mt-3 max-h-48 overflow-y-auto rounded-md bg-zinc-950/60 p-2.5 text-left ring-1 ring-inset ring-zinc-800"
          >
            <ul class="space-y-1.5 text-xs font-mono text-zinc-200 select-text">
              <li
                v-for="conflict in visibleCasConflicts"
                :key="conflict.path"
                class="flex items-start justify-between gap-2"
              >
                <span class="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                  {{ conflict.path }}
                </span>
                <span
                  :class="[
                    conflict.kind === 'modified'
                      ? 'bg-amber-500/10 text-amber-300 ring-amber-500/30'
                      : 'bg-blue-500/10 text-blue-300 ring-blue-500/30',
                    'shrink-0 rounded px-1.5 py-0.5 font-sans text-[10px] font-medium ring-1 ring-inset',
                  ]"
                >
                  {{ conflict.kind === "modified" ? "Modified" : "Existing file" }}
                </span>
              </li>
              <li
                v-if="hiddenCasConflictCount > 0"
                class="pt-1 font-sans text-zinc-400"
              >
                … and {{ hiddenCasConflictCount }} more
              </li>
            </ul>
          </div>

          <div
            class="mt-3 rounded-md bg-zinc-950/40 px-3 py-2 text-left text-xs text-zinc-400 ring-1 ring-inset ring-zinc-800/80 space-y-1"
          >
            <p>
              <span class="font-medium text-zinc-200">Rename &amp; update:</span>
              keeps each file right beside the new one as
              <code class="font-mono text-zinc-300">&lt;name&gt;.modified.YYYYMMDD</code>
              (some games or anti-cheat may scan folders for extra files).
            </p>
            <p>
              <span class="font-medium text-zinc-200">Overwrite:</span>
              discards your local changes to these files and installs cleanly.
            </p>
          </div>
        </div>
      </div>
    </template>
    <template #buttons>
      <LoadingButton
        :loading="casConflictActionLoading === 'rename'"
        :disabled="casConflictActionLoading !== null"
        @click="() => confirmCasConflictPolicy('rename')"
        class="w-full sm:w-fit"
      >
        Rename &amp; update
      </LoadingButton>
      <button
        type="button"
        :disabled="casConflictActionLoading !== null"
        @click="() => confirmCasConflictPolicy('overwrite')"
        class="mt-3 inline-flex w-full justify-center rounded-md bg-red-600/20 px-3 py-2 text-sm font-semibold text-red-200 shadow-sm ring-1 ring-inset ring-red-500/40 hover:bg-red-600/30 disabled:opacity-50 sm:mt-0 sm:w-auto"
      >
        {{ casConflictActionLoading === "overwrite" ? "Starting..." : "Overwrite" }}
      </button>
      <button
        type="button"
        :disabled="casConflictActionLoading !== null"
        @click="() => { casConflictPrompt = null; }"
        class="mt-3 inline-flex w-full justify-center rounded-md bg-zinc-800 px-3 py-2 text-sm font-semibold text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-700 hover:bg-zinc-900 disabled:opacity-50 sm:mt-0 sm:w-auto"
      >
        Cancel
      </button>
    </template>
  </ModalTemplate>
</template>

<script setup lang="ts">
import {
  Listbox,
  ListboxButton,
  ListboxLabel,
  ListboxOption,
  ListboxOptions,
} from "@headlessui/vue";
import {
  CheckIcon,
  ChevronUpDownIcon,
  WrenchIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  XMarkIcon,
  ArrowsPointingOutIcon,
  PhotoIcon,
  PlayIcon,
  InformationCircleIcon,
} from "@heroicons/vue/20/solid";
import {
  BuildingStorefrontIcon,
  ExclamationTriangleIcon,
} from "@heroicons/vue/24/outline";
import {
  ArrowDownTrayIcon,
  CheckCircleIcon,
  MapPinIcon,
  MinusIcon,
  ServerIcon,
  XCircleIcon,
} from "@heroicons/vue/24/solid";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { micromark } from "micromark";
import { InstalledType, type GameStatus } from "~/types";

interface CasGameInfo {
  snapshots: Array<{
    treeHash: string;
    sourceName: string | null;
    totalSize: number;
    fileCount: number;
    createdAt: string;
  }>;
  tracks: Array<{
    name: string;
    headTreeHash: string;
    isDefault?: boolean;
    updatedAt: string;
  }>;
  tags: Array<{ name: string; treeHash: string; createdAt: string }>;
}

interface CasInstalledRecord {
  installDir: string;
  treeHash: string;
  refKind: "track" | "tag" | "snapshot";
  refName: string;
  updatedAt: number;
}

interface CasGameStateResponse {
  installed: CasInstalledRecord | null;
  active: unknown | null;
  lastError: string | null;
  playerBackupsAvailable?: boolean;
}

interface CasSelectableVersion {
  key: string;
  label: string;
  treeHash: string;
  refKind: "track" | "tag" | "snapshot";
  refName: string;
  isInstalled: boolean;
}

type CasConflictPolicy = "backup" | "rename" | "overwrite";

interface CasUpdateConflict {
  path: string;
  kind: "modified" | "unowned";
}

interface CasConflictCheckResult {
  installDir: string;
  conflicts: CasUpdateConflict[];
}

interface CasConflictPrompt {
  gameName: string;
  treeHash: string;
  refKind: string;
  refName: string;
  installDirIndex: number | null;
  conflicts: CasUpdateConflict[];
}

const route = useRoute();
const router = useRouter();
const id = route.params.id?.toString();
if (!id) throw new Error("Missing game ID");

const { game, status, version } = await useGame(id);

const casInfo = ref<CasGameInfo | null>(null);
const casState = ref<CasGameStateResponse | null>(null);
const selectedCasOptionIdx = ref(0);
let unlistenCasState: UnlistenFn | null = null;
let unlistenVersionAvailable: UnlistenFn | null = null;
let unlistenGameUpdated: UnlistenFn | null = null;

async function loadCasData() {
  try {
    const [info, state] = await Promise.all([
      invoke<CasGameInfo>("fetch_cas_game_info", { gameId: game.id }),
      invoke<CasGameStateResponse>("get_cas_install_state", {
        gameId: game.id,
      }),
    ]);
    casInfo.value = info;
    casState.value = state;
  } catch {
    casInfo.value = null;
  }
}

onMounted(async () => {
  await loadCasData();
  unlistenCasState = await listen<CasGameStateResponse>(
    `cas/state/${game.id}`,
    (event) => {
      casState.value = event.payload;
    },
  );
  unlistenVersionAvailable = await listen<{ gameId: string }>(
    "client_event/version_available",
    (event) => {
      if (event.payload?.gameId === game.id) {
        void loadCasData();
      }
    },
  );
  unlistenGameUpdated = await listen<{ gameId: string }>(
    "client_event/game_updated",
    (event) => {
      if (event.payload?.gameId === game.id) {
        void Promise.all([refreshGame(game.id), loadCasData()]);
      }
    },
  );
});

onUnmounted(() => {
  if (unlistenCasState) unlistenCasState();
  if (unlistenVersionAvailable) unlistenVersionAvailable();
  if (unlistenGameUpdated) unlistenGameUpdated();
});

const isCasGame = computed(
  () => !!casInfo.value && casInfo.value.snapshots.length > 0,
);

const casVersionOptions = computed<CasSelectableVersion[]>(() => {
  if (!casInfo.value) return [];
  const opts: CasSelectableVersion[] = [];
  const sizeByHash = new Map(
    casInfo.value.snapshots.map((s) => [s.treeHash, s.totalSize]),
  );
  const tagByHash = new Map<string, string>();
  for (const tag of casInfo.value.tags) {
    if (!tagByHash.has(tag.treeHash)) tagByHash.set(tag.treeHash, tag.name);
  }
  const fmtSize = (bytes: number) => `${formatKilobytes(bytes / 1000)}B`;

  const installed = casState.value?.installed;

  for (const t of casInfo.value.tracks) {
    const sz = sizeByHash.get(t.headTreeHash) ?? 0;
    const tagHint = tagByHash.get(t.headTreeHash);
    const isInstalled =
      installed?.refKind === "track" && installed.refName === t.name;
    const metaParts: string[] = [];
    if (isInstalled) metaParts.push("Installed");
    if (t.isDefault) metaParts.push("Default");
    if (tagHint) metaParts.push(tagHint);
    const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";
    opts.push({
      key: `track:${t.name}`,
      label: `Track: ${t.name}${metaSuffix} — ${fmtSize(sz)}`,
      treeHash: t.headTreeHash,
      refKind: "track",
      refName: t.name,
      isInstalled,
    });
  }
  for (const tag of casInfo.value.tags) {
    const sz = sizeByHash.get(tag.treeHash) ?? 0;
    const isInstalled =
      installed?.refKind === "tag" && installed.refName === tag.name;
    opts.push({
      key: `tag:${tag.name}`,
      label: `Tag: ${tag.name}${isInstalled ? " (Installed)" : ""} — ${fmtSize(sz)}`,
      treeHash: tag.treeHash,
      refKind: "tag",
      refName: tag.name,
      isInstalled,
    });
  }
  for (const s of casInfo.value.snapshots) {
    const isInstalled =
      installed?.refKind === "snapshot" && installed.treeHash === s.treeHash;
    opts.push({
      key: `snap:${s.treeHash}`,
      label: `Snapshot: ${s.sourceName ?? s.treeHash.slice(0, 12)}${isInstalled ? " (Installed)" : ""} — ${fmtSize(s.totalSize)}`,
      treeHash: s.treeHash,
      refKind: "snapshot",
      refName: s.sourceName ?? s.treeHash.slice(0, 12),
      isInstalled,
    });
  }
  return opts;
});

const casUpdateAvailable = computed(() => {
  if (!isCasGame.value || !casState.value?.installed || !casInfo.value) {
    return false;
  }
  if (casState.value.installed.refKind !== "track") return false;
  if (!version.value?.userConfiguration?.enableUpdates) return false;
  const track = casInfo.value.tracks.find(
    (t) => t.name === casState.value!.installed!.refName,
  );
  return !!track && track.headTreeHash !== casState.value.installed.treeHash;
});

const casUpdatesLockedReason = computed<string | undefined>(() => {
  if (!isCasGame.value || !casState.value?.installed) return undefined;
  if (casState.value.installed.refKind === "track") return undefined;
  return `Update checks are disabled while pinned to ${casState.value.installed.refKind} "${casState.value.installed.refName}". Switch to a release track via Play → Install to enable automatic update checks.`;
});

const effectiveStatus = computed<GameStatus>(() => {
  if (!isCasGame.value) return status.value;
  if (casState.value?.active) {
    return { type: "Downloading" };
  }
  if (casState.value?.installed) {
    return {
      type: "Installed",
      install_type: { type: InstalledType.Installed },
      version_id: casState.value.installed.treeHash,
      install_dir: casState.value.installed.installDir,
      update_available: casUpdateAvailable.value,
    };
  }
  return { type: "Remote" };
});

const bannerUrl = computed(() => useObject(game.mBannerObjectId));

const htmlDescription = computed(() => micromark(game.mDescription));

function formatPlaytime(seconds: number): string {
  return `${(seconds / 3600).toFixed(1)}h`;
}

const installFlowOpen = ref(false);
const versionOptions = ref<undefined | Array<VersionOption>>();
const installDirs = ref<undefined | Array<string>>();
const currentImageIndex = ref(0);

const configureModalOpen = ref(false);

async function installFlow() {
  installFlowOpen.value = true;
  versionOptions.value = undefined;
  installDirs.value = undefined;
  installError.value = undefined;

  try {
    installDirs.value = await invoke("fetch_download_dir_stats");
    if (isCasGame.value) {
      await loadCasData();
      const installedIdx = casVersionOptions.value.findIndex(
        (opt) => opt.isInstalled,
      );
      selectedCasOptionIdx.value = installedIdx >= 0 ? installedIdx : 0;
    } else {
      versionOptions.value = await invoke("fetch_game_version_options", {
        gameId: game.id,
      });
    }
  } catch (error) {
    installError.value = (error as string).toString();
    versionOptions.value = undefined;
  }
}

const casConflictPrompt = ref<CasConflictPrompt | null>(null);
const casConflictActionLoading = ref<"rename" | "overwrite" | null>(null);
const casCheckingConflicts = ref(false);
const casConflictModalOpen = computed({
  get: () => casConflictPrompt.value !== null,
  set: (value: boolean) => {
    if (!value && casConflictActionLoading.value === null) {
      casConflictPrompt.value = null;
    }
  },
});
const maxVisibleCasConflicts = 200;
const visibleCasConflicts = computed(
  () => casConflictPrompt.value?.conflicts.slice(0, maxVisibleCasConflicts) ?? [],
);
const hiddenCasConflictCount = computed(() =>
  Math.max(
    0,
    (casConflictPrompt.value?.conflicts.length ?? 0) - maxVisibleCasConflicts,
  ),
);

async function requestCasDownload(params: {
  treeHash: string;
  refKind: string;
  refName: string;
  installDirIndex: number | null;
}): Promise<boolean> {
  casCheckingConflicts.value = true;
  try {
    const check = await invoke<CasConflictCheckResult>(
      "check_cas_update_conflicts",
      {
        gameId: game.id,
        gameName: game.mName,
        treeHash: params.treeHash,
        installDirIndex: params.installDirIndex,
      },
    );
    if (check.conflicts.length > 0) {
      casConflictPrompt.value = {
        gameName: game.mName,
        treeHash: params.treeHash,
        refKind: params.refKind,
        refName: params.refName,
        installDirIndex: params.installDirIndex,
        conflicts: check.conflicts,
      };
      return false;
    }
    await invoke("start_cas_download", {
      gameId: game.id,
      gameName: game.mName,
      treeHash: params.treeHash,
      refKind: params.refKind,
      refName: params.refName,
      installDirIndex: params.installDirIndex,
      conflictPolicy: "rename" satisfies CasConflictPolicy,
    });
    return true;
  } finally {
    casCheckingConflicts.value = false;
  }
}

async function confirmCasConflictPolicy(policy: "rename" | "overwrite") {
  const prompt = casConflictPrompt.value;
  if (!prompt || casConflictActionLoading.value !== null) return;
  casConflictActionLoading.value = policy;
  try {
    await invoke("start_cas_download", {
      gameId: game.id,
      gameName: game.mName,
      treeHash: prompt.treeHash,
      refKind: prompt.refKind,
      refName: prompt.refName,
      installDirIndex: prompt.installDirIndex,
      conflictPolicy: policy satisfies CasConflictPolicy,
    });
    casConflictPrompt.value = null;
  } catch (e) {
    casConflictPrompt.value = null;
    createModal(
      ModalType.Notification,
      {
        title: `Couldn't update "${game.mName}"`,
        description: `Drop failed to start the update for "${game.mName}": ${e}`,
        buttonText: "Close",
      },
      (e, c) => c(),
    );
  } finally {
    casConflictActionLoading.value = null;
  }
}

async function updateCasTrack() {
  if (!casState.value?.installed || !casInfo.value || casCheckingConflicts.value) {
    return;
  }
  const track = casInfo.value.tracks.find(
    (t) => t.name === casState.value!.installed!.refName,
  );
  if (!track) return;
  try {
    await requestCasDownload({
      treeHash: track.headTreeHash,
      refKind: "track",
      refName: track.name,
      installDirIndex: null,
    });
  } catch (e) {
    createModal(
      ModalType.Notification,
      {
        title: `Couldn't update "${game.mName}"`,
        description: `Drop couldn't check local files before updating "${game.mName}": ${e}`,
        buttonText: "Close",
      },
      (e, c) => c(),
    );
  }
}

const installLoading = ref(false);
const installError = ref<string | undefined>();
const installVersionIndex = ref(-1);
const installDir = ref(0);
const installDepsDisabled = ref<{ [key: string]: boolean }>({});

async function install() {
  try {
    installLoading.value = true;
    if (isCasGame.value) {
      const opt = casVersionOptions.value[selectedCasOptionIdx.value];
      if (!opt) throw new Error("Please select a version or track");
      await requestCasDownload({
        treeHash: opt.treeHash,
        refKind: opt.refKind,
        refName: opt.refName,
        installDirIndex: installDir.value,
      });
      installFlowOpen.value = false;
      installLoading.value = false;
      return;
    }

    if (!versionOptions.value) throw new Error("Versions have not been loaded");
    const versionOption =
      versionOptions.value[Math.max(installVersionIndex.value, 0)];
    if (!versionOption) throw new Error("Select an available version");
    const isLatest = installVersionIndex.value == -1;

    const games = [
      { gameId: game.id, versionId: versionOption.versionId },
      ...versionOption.requiredContent
        .filter((v) => !installDepsDisabled.value[v.versionId])
        .map((v) => ({ gameId: v.gameId, versionId: v.versionId })),
    ];

    for (const game of games) {
      await invoke("download_game", {
        gameId: game.gameId,
        versionId: game.versionId,
        installDir: installDir.value,
        targetPlatform: versionOption.platform,
        enableUpdates: isLatest,
      });
    }

    installFlowOpen.value = false;
  } catch (error) {
    installError.value = (error as string).toString();
  }

  installLoading.value = false;
}

const currentVersionOption = computed(
  () => versionOptions.value?.[Math.max(installVersionIndex.value, 0)],
);

function formatVersionOptionText(index: number) {
  if (!versionOptions.value) return undefined;
  const versionOption = versionOptions.value[Math.max(index, 0)];
  if (!versionOption) return undefined;
  const template = `${versionOption.displayName || versionOption.versionPath} on ${versionOption.platform}, ${formatKilobytes(versionOption.size.installSize / 1024)}B`;
  if (index == -1) {
    return `Latest (${template})`;
  }
  return template;
}

async function resumeDownload() {
  try {
    await invoke("resume_download", { gameId: game.id });
  } catch (e) {
    console.error(e);
  }
}

const launchOptions = ref<Array<{ name: string }> | undefined>(undefined);
const launchOptionsOpen = computed(() => launchOptions.value !== undefined);

async function launch() {
  if (isCasGame.value) {
    // Ensure server launch options are synced into drop.db before launching
    // through Drop's native PROCESS_MANAGER.
    await loadCasData();
  }
  if (
    status.value.type == "Installed" &&
    status.value.install_type.type == InstalledType.SetupRequired
  ) {
    await launchIndex(0);
    return;
  }
  try {
    const fetchedLaunchOptions = await invoke<Array<{ name: string }>>(
      "get_launch_options",
      { id: game.id },
    );
    if (fetchedLaunchOptions.length == 1) {
      await launchIndex(0);
      return;
    }
    launchOptions.value = fetchedLaunchOptions;
  } catch (e) {
    createModal(
      ModalType.Notification,
      {
        title: `Couldn't run "${game.mName}"`,
        description: `Drop failed to launch "${game.mName}": ${e}`,
        buttonText: "Close",
      },
      (e, c) => c(),
    );
    console.error(e);
  }
}

const dependencyRequiredModal = ref<
  { gameId: string; versionId: string } | undefined
>(undefined);

async function launchIndex(index: number) {
  launchOptions.value = undefined;
  try {
    const result = await invoke<LaunchResult>("launch_game", {
      id: game.id,
      index,
    });
    if (result.result == "InstallRequired") {
      dependencyRequiredModal.value = {
        gameId: result.data[0],
        versionId: result.data[1],
      };
    }
  } catch (e) {
    createModal(
      ModalType.Notification,
      {
        title: `Couldn't run "${game.mName}"`,
        description: `Drop failed to launch "${game.mName}": ${e}`,
        buttonText: "Close",
      },
      (e, c) => c(),
    );
  }
}

async function queue() {
  router.push("/queue");
}

interface CasUninstallOutcome {
  install_dir: string | null;
  removed_files: number;
  directory_removed: boolean;
  remaining_entries: string[];
}

async function uninstall() {
  if (isCasGame.value) {
    try {
      const outcome = await invoke<CasUninstallOutcome>("uninstall_cas_game", {
        gameId: game.id,
      });
      if (
        outcome &&
        !outcome.directory_removed &&
        outcome.remaining_entries.length > 0
      ) {
        const maxItems = 50;
        const items = outcome.remaining_entries.slice(0, maxItems);
        const extra = outcome.remaining_entries.length - items.length;
        if (extra > 0) {
          items.push(`… and ${extra} more`);
        }
        createModal(
          ModalType.Notification,
          {
            title: `User files preserved for "${game.mName}"`,
            description:
              "Game files were removed, while the following untracked or modified items were kept:",
            items,
            detail: outcome.install_dir
              ? { label: "Location", value: outcome.install_dir }
              : undefined,
            footerNote:
              "Reinstalling this game later will keep using this folder.",
            buttonText: "Close",
          },
          (e, c) => c(),
        );
      }
    } catch (e) {
      createModal(
        ModalType.Notification,
        {
          title: `Couldn't uninstall "${game.mName}"`,
          description: `Drop failed to uninstall "${game.mName}": ${e}`,
          buttonText: "Close",
        },
        (e, c) => c(),
      );
    }
    return;
  }
  await invoke("uninstall_game", { gameId: game.id });
}

async function kill() {
  try {
    await invoke("kill_game", { gameId: game.id });
  } catch (e) {
    createModal(
      ModalType.Notification,
      {
        title: `Couldn't stop "${game.mName}"`,
        description: `Drop failed to stop "${game.mName}": ${e}`,
        buttonText: "Close",
      },
      (e, c) => c(),
    );
    console.error(e);
  }
}

function nextImage() {
  currentImageIndex.value =
    (currentImageIndex.value + 1) % game.mImageCarouselObjectIds.length;
}

function previousImage() {
  currentImageIndex.value =
    (currentImageIndex.value - 1 + game.mImageCarouselObjectIds.length) %
    game.mImageCarouselObjectIds.length;
}

const fullscreenImage = ref<string | null>(null);
</script>

<style scoped>
.fade-enter-active,
.fade-leave-active {
  transition: opacity 0.3s ease;
}

.fade-enter-from,
.fade-leave-to {
  opacity: 0;
}

.slide-enter-active,
.slide-leave-active {
  transition: all 0.3s ease;
  position: absolute;
}

.slide-enter-from {
  opacity: 0;
  transform: translateX(100%);
}

.slide-leave-to {
  opacity: 0;
  transform: translateX(-100%);
}

.custom-scrollbar {
  scrollbar-width: thin;
  scrollbar-color: rgb(82 82 91) transparent;
}

.custom-scrollbar::-webkit-scrollbar {
  width: 6px;
}

.custom-scrollbar::-webkit-scrollbar-track {
  background: transparent;
}

.custom-scrollbar::-webkit-scrollbar-thumb {
  background-color: rgb(82 82 91);
  border-radius: 3px;
}
</style>
