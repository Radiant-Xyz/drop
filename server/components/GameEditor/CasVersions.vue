<template>
  <div class="p-6 max-w-6xl w-full mx-auto space-y-6 text-zinc-100">
    <!-- Header & Maintenance Actions -->
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 class="text-xl font-bold font-display">
          Versions &amp; Deduplication
        </h2>
        <p class="text-sm text-zinc-400">
          Throw any full game folder or .zip snapshot in, assign tracks and
          tags, and let Drop deduplicate and cross-patch automatically.
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          class="rounded-md bg-zinc-800 px-3 py-1.5 text-sm font-semibold hover:bg-zinc-700 disabled:opacity-50"
          :disabled="busy || loading || !casState"
          :aria-expanded="verifyConfirmation === 'verify'"
          aria-controls="cas-verification-confirmation"
          :aria-label="$t('casMaintenance.verifyLabel')"
          @click="toggleVerifyConfirmation('verify')"
        >
          Verify
        </button>
        <button
          type="button"
          class="rounded-md bg-zinc-800 px-3 py-1.5 text-sm font-semibold hover:bg-zinc-700 disabled:opacity-50"
          :disabled="busy || loading || !casState"
          :aria-expanded="verifyConfirmation === 'deep'"
          aria-controls="cas-verification-confirmation"
          :aria-label="$t('casMaintenance.deepVerifyLabel')"
          @click="toggleVerifyConfirmation('deep')"
        >
          Deep Verify
        </button>
        <button
          v-if="casState && !sharedCas"
          type="button"
          class="rounded-md bg-zinc-800 px-3 py-1.5 text-sm font-semibold hover:bg-zinc-700 disabled:opacity-50"
          :disabled="busy"
          @click="
            verifyConfirmation = null;
            showRepackConfirm = !showRepackConfirm;
            showCleanupConfirm = false;
          "
        >
          Optimize Storage
        </button>
        <button
          v-if="casState && !sharedCas && !loading"
          type="button"
          class="rounded-md bg-amber-700/80 px-3 py-1.5 text-sm font-semibold hover:bg-amber-600 disabled:opacity-50"
          :disabled="busy"
          @click="
            verifyConfirmation = null;
            showCleanupConfirm = !showCleanupConfirm;
            showRepackConfirm = false;
          "
        >
          Clean Up Unused Data
        </button>
      </div>
    </div>

    <p v-if="sharedCas" class="text-sm text-zinc-400">
      {{ $t("casMaintenance.gameSharedMaintenanceHelp") }}
      <NuxtLink
        :to="libraryMaintenanceLink"
        class="text-blue-400 hover:text-blue-300"
        >{{ $t("casMaintenance.openLibraryMaintenance") }}</NuxtLink
      >
    </p>

    <section
      v-if="verifyConfirmation && casState"
      id="cas-verification-confirmation"
      aria-labelledby="cas-verification-title"
      class="rounded-lg border border-blue-600/70 bg-blue-950/35 p-4 space-y-3 text-sm"
    >
      <div class="space-y-1">
        <h3 id="cas-verification-title" class="font-semibold text-blue-200">
          {{
            verifyConfirmation === "deep"
              ? $t("casMaintenance.deepVerifyTitle")
              : $t("casMaintenance.verifyTitle")
          }}
        </h3>
        <p class="text-xs text-zinc-300 leading-relaxed">
          {{ $t("casMaintenance.verifyScopeHelp") }}
        </p>
        <p class="text-xs text-zinc-300 leading-relaxed">
          {{
            verifyConfirmation === "deep"
              ? $t("casMaintenance.deepVerifyHelp")
              : $t("casMaintenance.verifyHelp")
          }}
        </p>
        <p class="text-xs text-zinc-400">
          {{ $t("casMaintenance.verifyReadOnlyHelp") }}
        </p>
      </div>
      <div class="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          class="rounded-md bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-700"
          :disabled="busy"
          @click="verifyConfirmation = null"
        >
          {{ $t("cancel") }}
        </button>
        <button
          type="button"
          class="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
          :disabled="busy"
          @click="triggerVerify(verifyConfirmation === 'deep')"
        >
          {{
            verifyConfirmation === "deep"
              ? $t("casMaintenance.startDeepVerify")
              : $t("casMaintenance.startVerify")
          }}
        </button>
      </div>
    </section>

    <!-- Optimize Storage (Repack) Confirmation Panel -->
    <div
      v-if="showRepackConfirm && casState && !sharedCas"
      class="rounded-lg border border-blue-600/70 bg-blue-950/35 p-4 space-y-3 text-sm"
    >
      <div class="space-y-1">
        <h3 class="font-semibold text-blue-200">
          Optimize Storage (Repack Deltas)?
        </h3>
        <p class="text-xs text-zinc-300 leading-relaxed">
          {{ $t("casMaintenance.optimizeGameHelp") }}
        </p>
        <p class="text-xs text-zinc-400">
          Every replaced recipe is round-trip verified against its BLAKE3 hash
          before updating, and snapshot hashes never change. You can cancel the
          task at any time.
        </p>
      </div>

      <div class="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          class="rounded-md bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-700"
          :disabled="busy"
          @click="showRepackConfirm = false"
        >
          Cancel
        </button>
        <button
          type="button"
          class="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
          :disabled="busy"
          @click="triggerRepack"
        >
          Start Optimization
        </button>
      </div>
    </div>

    <!-- Clean Up Unused Data Confirmation Panel -->
    <div
      v-if="showCleanupConfirm && !sharedCas"
      class="rounded-lg border border-amber-600/80 bg-amber-950/35 p-4 space-y-3 text-sm"
    >
      <div class="space-y-1">
        <h3 class="font-semibold text-amber-200">
          Clean Up Unused Storage Data?
        </h3>
        <p class="text-xs text-zinc-300 leading-relaxed">
          This scans the game&rsquo;s CAS store and reclaims
          <strong
            >orphaned chunks, recipes, and leftover temporary files</strong
          >
          from previously deleted snapshots or interrupted ingests.
        </p>
        <p class="text-xs text-zinc-400">
          <strong>All snapshots in the table below are kept safe</strong>—even
          untagged ones—along with any delta bases they rely on and any pending
          staged uploads. To remove a snapshot, delete it explicitly in the
          Snapshots table first, then run cleanup.
        </p>
      </div>

      <div class="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          class="rounded-md bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-zinc-200 hover:bg-zinc-700"
          :disabled="busy"
          @click="showCleanupConfirm = false"
        >
          Cancel
        </button>
        <button
          type="button"
          class="rounded-md bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500 disabled:opacity-50"
          :disabled="busy"
          @click="confirmCleanup"
        >
          Start Cleanup
        </button>
      </div>
    </div>

    <!-- Error / Task Banner -->
    <div
      v-if="errorMessage"
      class="rounded-md border border-red-700 bg-red-950/60 px-4 py-3 text-sm text-red-200"
    >
      {{ errorMessage }}
    </div>
    <!-- Inline Live Task Progress -->
    <div
      v-if="lastTaskId"
      :class="[
        'rounded-lg border p-4 space-y-3',
        activeTask?.error
          ? 'border-red-700 bg-red-950/40'
          : activeTask?.success
            ? 'border-emerald-700/80 bg-emerald-950/30'
            : taskViewState === 'unavailable'
              ? 'border-amber-700/80 bg-amber-950/30'
              : 'border-blue-700/80 bg-blue-950/30',
      ]"
    >
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex items-center gap-2.5 min-w-0">
          <span
            v-if="activeTask?.success"
            class="inline-flex h-2.5 w-2.5 shrink-0 rounded-full bg-emerald-400"
            aria-hidden="true"
          />
          <span
            v-else-if="activeTask?.error"
            class="inline-flex h-2.5 w-2.5 shrink-0 rounded-full bg-red-500"
            aria-hidden="true"
          />
          <span
            v-else-if="
              taskViewState === 'running' || taskViewState === 'loading'
            "
            class="inline-flex h-2.5 w-2.5 shrink-0 rounded-full bg-blue-400 animate-pulse"
            aria-hidden="true"
          />
          <span class="text-sm font-semibold text-zinc-100 truncate">
            {{ activeTask?.name || lastTaskLabel }}
          </span>
          <span class="text-xs text-zinc-400 shrink-0">
            {{ taskLabels[taskViewState] }}
          </span>
        </div>
        <div class="flex items-center gap-2 shrink-0">
          <button
            v-if="isTaskRunning"
            type="button"
            class="rounded bg-red-700/90 px-2.5 py-1 text-xs font-semibold text-white hover:bg-red-600 disabled:opacity-50"
            :disabled="cancellingTask"
            @click="cancelActiveTask"
          >
            {{ cancellingTask ? "Cancelling…" : "Cancel Task" }}
          </button>
          <NuxtLink
            v-if="taskViewState !== 'unavailable'"
            :to="`/admin/task/${lastTaskId}`"
            class="rounded bg-zinc-800 px-2.5 py-1 text-xs font-semibold text-zinc-200 hover:bg-zinc-700"
          >
            Open Full Log &rarr;
          </NuxtLink>
          <button
            type="button"
            class="rounded bg-zinc-900 border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
            @click="dismissTask"
          >
            Dismiss
          </button>
        </div>
      </div>

      <div
        v-if="activeTask?.error"
        class="rounded border border-red-800 bg-red-950/70 px-3 py-2 text-xs text-red-200"
      >
        <div class="font-semibold">{{ activeTask.error.title }}</div>
        <div class="text-red-200/80 mt-0.5">
          {{ activeTask.error.description }}
        </div>
      </div>

      <TaskConnectionNotice :state="taskSyncState" :message="taskSyncMessage" />
      <TaskProgress
        v-if="activeTask"
        :task="activeTask"
        :active="taskViewState === 'running'"
      />

      <div
        v-if="activeTask && activeTask.log.length > 0"
        class="bg-zinc-950/90 border border-zinc-800/80 rounded-md p-2 max-h-40 flex flex-col-reverse overflow-y-auto gap-y-0.5 text-xs"
      >
        <LogLine
          v-for="(_, idx) in recentTaskLogs"
          :key="idx"
          :log="parseTaskLog(recentTaskLogs.at(-(idx + 1)))"
        />
      </div>
    </div>

    <!-- Pending / Interrupted Staged Uploads Banner -->
    <div
      v-if="visibleStagedUploads.length > 0"
      class="rounded-lg border border-amber-600/80 bg-amber-950/40 p-4 space-y-3"
    >
      <div>
        <h3 class="text-sm font-semibold text-amber-200">
          Pending &amp; Incomplete Archives ({{ visibleStagedUploads.length }})
        </h3>
        <p class="text-xs text-amber-200/80 mt-0.5">
          These staged archives have not finished uploading or ingesting yet and
          are kept until you resume or explicitly discard them.
        </p>
      </div>
      <div class="space-y-2">
        <div
          v-for="u in visibleStagedUploads"
          :key="u.uploadId"
          class="flex flex-wrap items-center justify-between gap-3 rounded bg-zinc-950/80 border border-amber-800/50 px-3 py-2 text-sm"
        >
          <div class="flex flex-wrap items-center gap-2">
            <span class="font-semibold text-zinc-100">{{ u.filename }}</span>
            <span
              v-if="u.parts && u.parts.length > 1"
              class="text-xs text-zinc-400"
              >{{ $t("casUploads.parts", { count: u.parts.length }) }}</span
            >
            <span
              v-if="u.status === 'uploading'"
              class="inline-flex items-center rounded-full bg-red-500/15 px-2 py-0.5 text-[11px] font-medium text-red-300 ring-1 ring-inset ring-red-500/30"
            >
              Incomplete upload
            </span>
            <span
              v-else
              class="inline-flex items-center rounded-full bg-amber-500/15 px-2 py-0.5 text-[11px] font-medium text-amber-300 ring-1 ring-inset ring-amber-500/30"
            >
              Ready to ingest
            </span>
            <span class="text-xs text-zinc-400">
              {{ formatBytes(u.sizeBytes) }} &middot;
              {{ new Date(u.createdAt).toLocaleString() }}
            </span>
          </div>
          <CasIngestOptionsFields
            v-if="resumeDrafts[u.uploadId]"
            v-model="resumeDrafts[u.uploadId]!"
            class="w-full"
            :password-supported="archiveSupportsPassword(u.filename)"
            :tracks="trackNames"
          />
          <div class="flex gap-2">
            <button
              v-if="u.status === 'uploading'"
              type="button"
              class="rounded bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              :disabled="busy"
              @click="triggerResumeUpload(u)"
            >
              Resume Upload
            </button>
            <button
              v-else
              type="button"
              class="rounded bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              :disabled="busy"
              @click="resumeStagedUpload(u.uploadId)"
            >
              Resume Ingest
            </button>
            <button
              type="button"
              class="rounded bg-red-800/80 px-3 py-1 text-xs font-semibold text-red-100 hover:bg-red-700 disabled:opacity-50"
              :disabled="busy"
              @click="discardStagedUpload(u.uploadId, u.filename)"
            >
              Discard Archive
            </button>
          </div>
        </div>
      </div>
      <input
        ref="resumeFileInputRef"
        type="file"
        multiple
        class="hidden"
        :aria-label="$t('casUploads.resume')"
        @change="onResumeFileSelected"
      />
    </div>

    <!-- Loading Indicator (initial fetch) -->
    <div
      v-if="loading && !casState"
      class="rounded-lg bg-zinc-950 border border-zinc-800 p-5 flex items-center gap-3 text-sm text-zinc-300"
      role="status"
      aria-live="polite"
    >
      <span
        class="inline-block h-5 w-5 shrink-0 animate-spin rounded-full border-2 border-zinc-600 border-t-blue-500"
        aria-hidden="true"
      />
      <div>
        <div class="font-medium text-zinc-100">
          Loading snapshots, tracks, and storage statistics&hellip;
        </div>
        <div class="text-xs text-zinc-500 mt-0.5">
          First-time stats calculation on large stores may take a moment and is
          cached automatically afterwards.
        </div>
      </div>
    </div>

    <!-- Storage Stats Cards -->
    <div v-if="casState" class="grid grid-cols-2 md:grid-cols-4 gap-3">
      <div class="rounded-lg bg-zinc-950 border border-zinc-800 p-4">
        <div class="text-xs uppercase text-zinc-400">Snapshots</div>
        <div class="text-2xl font-bold mt-1">
          {{ casState.snapshots.length }}
        </div>
        <div class="text-xs text-zinc-500 mt-1">
          {{ casState.tracks.length }} tracks &middot;
          {{ casState.tags.length }} tags
        </div>
      </div>
      <div class="rounded-lg bg-zinc-950 border border-zinc-800 p-4">
        <div class="text-xs uppercase text-zinc-400">Logical Raw Total</div>
        <div class="text-2xl font-bold mt-1">
          {{ formatBytes(casState.stats.logicalBytes) }}
        </div>
        <div class="text-xs text-zinc-500 mt-1">
          {{ $t("casMaintenance.logicalRawHelp") }}
        </div>
      </div>
      <div class="rounded-lg bg-zinc-950 border border-zinc-800 p-4">
        <div class="text-xs uppercase text-zinc-400">
          {{
            casState.stats.storageScope === "referenced"
              ? $t("casMaintenance.referencedStorage")
              : $t("casMaintenance.storedOnDisk")
          }}
        </div>
        <div
          :class="[
            'text-2xl font-bold mt-1 text-emerald-400',
            casState.statsRefreshing ? 'animate-pulse' : '',
          ]"
        >
          {{ formatBytes(casState.stats.storedBytes) }}
        </div>
        <div class="text-xs text-zinc-500 mt-1">
          {{ dedupPercent }} of logical raw
        </div>
        <p
          v-if="casState.statsRefreshing"
          class="text-xs text-emerald-300/90 animate-pulse mt-1"
        >
          {{ statsProgressText }}
        </p>
        <p
          v-if="casState.stats.storageScope === 'referenced'"
          class="text-xs text-zinc-500 mt-1"
        >
          {{ $t("casMaintenance.sharedStorageHelp") }}
        </p>
      </div>
      <div class="rounded-lg bg-zinc-950 border border-zinc-800 p-4">
        <div class="text-xs uppercase text-zinc-400">Recipes</div>
        <div
          :class="[
            'text-sm font-semibold mt-2 space-y-0.5 text-zinc-300',
            casState.statsRefreshing ? 'animate-pulse' : '',
          ]"
        >
          <div>Whole: {{ casState.stats.recipeCounts.whole }}</div>
          <div>FastCDC: {{ casState.stats.recipeCounts.chunked }}</div>
          <div>Delta: {{ casState.stats.recipeCounts.delta }}</div>
          <p
            v-if="casState.stats.storageScope === 'referenced'"
            class="text-xs text-zinc-500"
          >
            {{ $t("casMaintenance.sharedRecipesHelp") }}
          </p>
        </div>
      </div>
    </div>

    <!-- Ingest Panel -->
    <div class="rounded-lg bg-zinc-950 border border-zinc-800 p-5 space-y-4">
      <div class="flex items-center justify-between">
        <h3 class="text-base font-semibold">Ingest New Snapshot</h3>
        <div class="inline-flex rounded-md bg-zinc-900 p-0.5 text-xs">
          <button
            type="button"
            :class="[
              'px-3 py-1 rounded font-semibold',
              ingestMode === 'upload'
                ? 'bg-blue-600 text-white'
                : 'text-zinc-400 hover:text-zinc-200',
            ]"
            @click="ingestMode = 'upload'"
          >
            {{ $t("casUploads.uploadArchive") }}
          </button>
          <button
            type="button"
            :class="[
              'px-3 py-1 rounded font-semibold',
              ingestMode === 'path'
                ? 'bg-blue-600 text-white'
                : 'text-zinc-400 hover:text-zinc-200',
            ]"
            @click="ingestMode = 'path'"
          >
            From Server Path
          </button>
        </div>
      </div>

      <div v-if="ingestMode === 'path'" class="space-y-2">
        <label class="block text-xs text-zinc-400">{{
          $t("casUploads.pathLabel")
        }}</label>
        <input
          v-model="sourcePath"
          type="text"
          placeholder="/path/to/game-build-or-archive.zip"
          class="w-full rounded-md bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-zinc-100 focus:border-blue-500 focus:outline-none"
        />
      </div>

      <CasUploadComposer
        v-show="ingestMode === 'upload'"
        :game-id="game.id"
        :game-name="game.mName"
        :tracks="trackNames"
        @ingest-started="attachTask($event, 'CAS ingest task')"
      />
      <div v-if="ingestMode === 'path'" class="space-y-4">
        <CasIngestOptionsFields
          v-model="pathDraft"
          :tracks="trackNames"
          :password-supported="true"
        />
        <div class="flex justify-end">
          <button
            type="button"
            class="rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
            :disabled="busy || !sourcePath.trim()"
            @click="startIngest"
          >
            Start Ingest Task
          </button>
        </div>
      </div>
    </div>

    <!-- Release Tracks (Ordered Snapshot Groups + Active Head) -->
    <div
      v-if="casState && casState.snapshots.length > 0"
      class="rounded-lg bg-zinc-950 border border-zinc-800 p-4 space-y-3"
    >
      <div>
        <h3 class="text-base font-semibold">Release Tracks</h3>
        <p class="text-xs text-zinc-400">
          Group and order snapshots into release tracks. Each track points to
          one active head snapshot that subscribed clients update to, and any
          snapshot can belong to multiple tracks.
        </p>
      </div>

      <div v-if="casState.tracks.length === 0" class="text-xs text-zinc-500">
        No release tracks yet. Create one below (e.g. <code>main</code> or
        <code>beta</code>).
      </div>
      <div v-else class="space-y-2">
        <div
          v-for="track in casState.tracks"
          :key="track.name"
          class="rounded-md bg-zinc-900/70 border border-zinc-800"
        >
          <div
            class="flex flex-wrap sm:flex-nowrap items-center gap-2 px-3 py-2 text-sm"
          >
            <button
              type="button"
              class="shrink-0 inline-flex size-7 items-center justify-center rounded text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              :title="
                expandedTracks[track.name]
                  ? 'Collapse track snapshots'
                  : 'Expand track snapshots'
              "
              @click="toggleTrackExpanded(track.name)"
            >
              {{ expandedTracks[track.name] ? "▾" : "▸" }}
            </button>
            <span
              class="shrink-0 inline-flex items-center gap-1.5 rounded-full bg-blue-600/20 border border-blue-500/40 px-2.5 py-0.5 text-xs font-semibold text-blue-300 min-w-20 justify-center"
            >
              <span>{{ track.name }}</span>
              <span
                v-if="track.isDefault"
                class="rounded-full bg-emerald-500/20 px-1.5 py-0.2 text-[10px] font-medium text-emerald-300"
              >
                Default
              </span>
            </span>
            <span class="shrink-0 text-[11px] text-zinc-400">
              ({{ track.snapshots.length }})
            </span>
            <span class="text-zinc-500 text-xs shrink-0">&rarr;</span>
            <UiSelect
              class="min-w-0 flex-1 max-w-full"
              :model-value="track.headTreeHash"
              :options="snapshotSelectOptions"
              :disabled="busy"
              @change="(val) => onTrackTargetChange(track.name, val)"
            />
            <button
              v-if="!track.isDefault"
              type="button"
              class="shrink-0 inline-flex min-h-9 items-center rounded-md bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-zinc-200 ring-1 ring-inset ring-zinc-700 hover:bg-zinc-700 disabled:opacity-50"
              :disabled="busy"
              @click="setDefaultTrack(track.name)"
            >
              Set Default
            </button>
            <button
              type="button"
              class="shrink-0 inline-flex min-h-9 items-center rounded-md px-2.5 py-1.5 text-xs font-medium text-red-400 hover:bg-red-950/60 hover:text-red-300 disabled:opacity-50"
              :disabled="busy"
              @click="removeTrack(track.name)"
            >
              Delete
            </button>
          </div>

          <!-- Expanded Ordered Snapshots in Track -->
          <div
            v-if="expandedTracks[track.name]"
            class="border-t border-zinc-800 rounded-b-md bg-zinc-950/60 px-3 py-3 space-y-2.5"
          >
            <div class="space-y-1.5">
              <div
                v-for="(entry, idx) in track.snapshots"
                :key="entry.treeHash"
                class="flex flex-wrap sm:flex-nowrap items-center justify-between gap-2 rounded bg-zinc-900/80 border border-zinc-800/80 px-2.5 py-1.5 text-xs"
              >
                <div class="flex items-center gap-2 min-w-0">
                  <div class="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      title="Move up"
                      class="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] leading-none text-zinc-300 hover:bg-zinc-700 disabled:opacity-30"
                      :disabled="busy || idx === 0"
                      @click="moveTrackSnapshot(track.name, idx, -1)"
                    >
                      ▲
                    </button>
                    <button
                      type="button"
                      title="Move down"
                      class="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] leading-none text-zinc-300 hover:bg-zinc-700 disabled:opacity-30"
                      :disabled="busy || idx === track.snapshots.length - 1"
                      @click="moveTrackSnapshot(track.name, idx, 1)"
                    >
                      ▼
                    </button>
                  </div>
                  <span class="font-medium text-zinc-100 truncate">
                    {{ snapshotLabel(entry.treeHash) }}
                  </span>
                  <span
                    v-if="entry.treeHash === track.headTreeHash"
                    class="shrink-0 rounded-full bg-blue-600/25 border border-blue-500/40 px-2 py-0.5 text-[10px] font-semibold text-blue-300"
                  >
                    Head
                  </span>
                </div>
                <div class="flex items-center gap-1.5 shrink-0">
                  <button
                    v-if="entry.treeHash !== track.headTreeHash"
                    type="button"
                    class="rounded bg-zinc-800 px-2 py-1 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                    :disabled="busy"
                    @click="onTrackTargetChange(track.name, entry.treeHash)"
                  >
                    Set as Head
                  </button>
                  <button
                    v-if="entry.treeHash !== track.headTreeHash"
                    type="button"
                    class="rounded px-2 py-1 text-[11px] text-red-400 hover:bg-red-950/60 hover:text-red-300 disabled:opacity-50"
                    :disabled="busy"
                    @click="removeSnapshotFromTrack(track.name, entry.treeHash)"
                  >
                    Remove
                  </button>
                </div>
              </div>
            </div>

            <!-- Add Snapshot to Track -->
            <div
              v-if="availableSnapshotsForTrack(track.name).length > 0"
              class="flex flex-wrap items-center gap-2 pt-1"
            >
              <UiSelect
                :model-value="addTrackSnapSelection[track.name] ?? ''"
                class="min-w-0 flex-1 max-w-md"
                :options="availableSnapshotsForTrack(track.name)"
                placeholder="Associate another snapshot with this track..."
                surface="dark"
                @change="(val) => (addTrackSnapSelection[track.name] = val)"
              />
              <button
                type="button"
                class="shrink-0 inline-flex min-h-9 items-center rounded-md bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-zinc-100 ring-1 ring-inset ring-zinc-700 hover:bg-zinc-700 disabled:opacity-50"
                :disabled="busy || !addTrackSnapSelection[track.name]"
                @click="addSnapshotToTrack(track.name)"
              >
                + Add to Track
              </button>
            </div>
          </div>
        </div>
      </div>

      <!-- Create New Track -->
      <div
        class="flex flex-wrap items-center gap-2 pt-2 border-t border-zinc-800"
      >
        <input
          v-model="newTrackName"
          type="text"
          placeholder="New track name (e.g. main, beta)"
          class="min-w-40 flex-1 rounded-md border-0 bg-zinc-900 py-1.5 px-3 text-sm leading-6 text-zinc-100 shadow-sm ring-1 ring-inset ring-zinc-800 placeholder:text-zinc-500 focus:ring-2 focus:ring-inset focus:ring-blue-600"
          @keyup.enter="createTrack"
        />
        <UiSelect
          v-model="newTrackHash"
          class="min-w-0 flex-1 max-w-full"
          :options="snapshotSelectOptions"
          placeholder="Select snapshot..."
          surface="dark"
        />
        <button
          type="button"
          class="shrink-0 inline-flex min-h-9 items-center rounded-md bg-blue-600 px-3 py-1.5 text-sm font-semibold leading-6 text-white hover:bg-blue-500 disabled:opacity-50"
          :disabled="busy || !newTrackName.trim() || !newTrackHash"
          @click="createTrack"
        >
          Create Track
        </button>
      </div>
    </div>

    <!-- Snapshot-Centric Sortable Table (Tags) -->
    <div
      v-if="casState"
      class="rounded-lg bg-zinc-950 border border-zinc-800 p-4 space-y-3"
    >
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 class="text-base font-semibold">Snapshots &amp; Tags</h3>
          <p class="text-xs text-zinc-400">
            Filter by track or click column headers to sort. Use the fixed
            <strong>+ Tag</strong> button on the right to attach version tags to
            any snapshot.
          </p>
        </div>
        <div
          v-if="casState.tracks.length > 0"
          class="flex flex-wrap items-center gap-1.5"
        >
          <button
            type="button"
            :class="[
              'rounded-full px-2.5 py-1 text-xs font-medium border transition-colors',
              trackFilter === '__all__'
                ? 'bg-blue-600/25 border-blue-500 text-blue-200'
                : 'bg-zinc-900 border-zinc-700 text-zinc-400 hover:text-zinc-200',
            ]"
            @click="trackFilter = '__all__'"
          >
            All ({{ casState.snapshots.length }})
          </button>
          <button
            v-for="t in casState.tracks"
            :key="`filter-${t.name}`"
            type="button"
            :class="[
              'rounded-full px-2.5 py-1 text-xs font-medium border transition-colors',
              trackFilter === t.name
                ? 'bg-blue-600/25 border-blue-500 text-blue-200'
                : 'bg-zinc-900 border-zinc-700 text-zinc-400 hover:text-zinc-200',
            ]"
            @click="trackFilter = t.name"
          >
            {{ t.name }} ({{ t.snapshots.length }})
          </button>
          <button
            type="button"
            :class="[
              'rounded-full px-2.5 py-1 text-xs font-medium border transition-colors',
              trackFilter === '__unassigned__'
                ? 'bg-blue-600/25 border-blue-500 text-blue-200'
                : 'bg-zinc-900 border-zinc-700 text-zinc-400 hover:text-zinc-200',
            ]"
            @click="trackFilter = '__unassigned__'"
          >
            Unassigned
          </button>
        </div>
      </div>

      <div
        v-if="casState.snapshots.length === 0"
        class="text-sm text-zinc-500 py-4 text-center"
      >
        No CAS snapshots ingested for this game yet.
      </div>
      <div v-else class="overflow-x-auto">
        <table class="w-full text-left text-sm">
          <thead
            class="text-xs uppercase text-zinc-400 border-b border-zinc-800 select-none"
          >
            <tr>
              <th class="py-2 pr-4">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 hover:text-zinc-100"
                  @click="toggleSort('source')"
                >
                  Snapshot
                  <span class="text-[10px]">{{ sortIndicator("source") }}</span>
                </button>
              </th>
              <th class="py-2 pr-4">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 hover:text-zinc-100"
                  @click="toggleSort('refs')"
                >
                  Tags
                  <span class="text-[10px]">{{ sortIndicator("refs") }}</span>
                </button>
              </th>
              <th class="py-2 pr-4 whitespace-nowrap">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 hover:text-zinc-100"
                  @click="toggleSort('files')"
                >
                  Files
                  <span class="text-[10px]">{{ sortIndicator("files") }}</span>
                </button>
              </th>
              <th class="py-2 pr-4 whitespace-nowrap">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 hover:text-zinc-100"
                  @click="toggleSort('size')"
                >
                  Raw Size
                  <span class="text-[10px]">{{ sortIndicator("size") }}</span>
                </button>
              </th>
              <th class="py-2 pr-4 whitespace-nowrap">
                <button
                  type="button"
                  class="inline-flex items-center gap-1 hover:text-zinc-100"
                  @click="toggleSort('ingested')"
                >
                  Ingested
                  <span class="text-[10px]">{{
                    sortIndicator("ingested")
                  }}</span>
                </button>
              </th>
              <th class="py-2 text-right w-36">
                <span class="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody class="divide-y divide-zinc-800/70">
            <template v-for="snap in sortedSnapshots" :key="snap.treeHash">
              <tr class="align-middle hover:bg-zinc-900/40">
                <!-- Source & Copyable Hash -->
                <td class="py-3 pr-4">
                  <div class="font-medium text-zinc-100">
                    {{ snap.sourceName ?? "Unnamed snapshot" }}
                  </div>
                  <button
                    type="button"
                    class="mt-0.5 font-mono text-xs text-zinc-500 hover:text-zinc-300"
                    :title="`Click to copy full hash: ${snap.treeHash}`"
                    @click="copyHash(snap.treeHash)"
                  >
                    {{
                      copiedHash === snap.treeHash
                        ? "Copied full hash!"
                        : `${snap.treeHash.slice(0, 12)}…`
                    }}
                  </button>
                </td>

                <!-- Tags (plus read-only active track badges) -->
                <td class="py-3 pr-4">
                  <div class="flex flex-wrap items-center gap-1.5">
                    <!-- Read-only Track Indicators (solid = Head, outlined = Member) -->
                    <span
                      v-for="trackName in snap.tracks"
                      :key="`track-${trackName}`"
                      class="inline-flex items-center rounded-full bg-blue-600/20 border border-blue-500/45 px-2 py-0.5 text-[11px] font-semibold text-blue-200"
                      :title="`Active head of release track '${trackName}'`"
                    >
                      {{ trackName }}
                    </span>
                    <span
                      v-for="trackName in snap.memberTracks"
                      :key="`member-${trackName}`"
                      class="inline-flex items-center rounded-full bg-zinc-900 border border-blue-500/30 px-2 py-0.5 text-[11px] font-medium text-blue-300/75"
                      :title="`Member of release track '${trackName}'`"
                    >
                      {{ trackName }}
                    </span>

                    <!-- Removable Tag Pills -->
                    <span
                      v-for="tagName in snap.tags"
                      :key="`tag-${tagName}`"
                      class="inline-flex items-center gap-1 rounded-full bg-emerald-600/20 border border-emerald-500/40 px-2.5 py-0.5 text-xs font-semibold text-emerald-300"
                    >
                      <span>{{ tagName }}</span>
                      <button
                        type="button"
                        class="text-emerald-300/70 hover:text-red-300 leading-none"
                        :title="`Delete tag ${tagName}`"
                        :disabled="busy"
                        @click="removeTag(tagName)"
                      >
                        &times;
                      </button>
                    </span>

                    <!-- Neutral hint when no tracks/tags -->
                    <span
                      v-if="
                        snap.tracks.length === 0 &&
                        snap.memberTracks.length === 0 &&
                        snap.tags.length === 0
                      "
                      class="text-xs text-zinc-500"
                    >
                      &mdash;
                    </span>
                  </div>
                </td>

                <td class="py-3 pr-4 text-zinc-300 whitespace-nowrap">
                  {{ snap.fileCount.toLocaleString() }}
                </td>
                <td class="py-3 pr-4 text-zinc-300 whitespace-nowrap">
                  {{ formatBytes(snap.totalSize) }}
                </td>
                <td class="py-3 pr-4 text-xs text-zinc-400 whitespace-nowrap">
                  {{ new Date(snap.createdAt).toLocaleString() }}
                </td>

                <!-- Fixed-Position Action Column (never shifts when tags change) -->
                <td class="py-3 text-right whitespace-nowrap space-x-1.5">
                  <button
                    type="button"
                    :class="[
                      'rounded px-2.5 py-1 text-xs font-medium border transition-colors',
                      activeTagHash === snap.treeHash
                        ? 'bg-emerald-600 border-emerald-500 text-white'
                        : 'bg-zinc-900 border-zinc-700 text-zinc-300 hover:border-emerald-500 hover:text-emerald-300',
                    ]"
                    :disabled="busy"
                    @click="toggleTagEditor(snap.treeHash)"
                  >
                    + Tag
                  </button>
                  <button
                    type="button"
                    class="rounded px-2 py-1 text-xs font-medium text-red-400 hover:bg-red-950/60 hover:text-red-300 disabled:opacity-50"
                    :disabled="busy"
                    @click="deleteSnapshot(snap)"
                  >
                    Delete
                  </button>
                </td>
              </tr>

              <!-- Expandable Inline Tag Editor Sub-Row -->
              <tr v-if="activeTagHash === snap.treeHash" class="bg-zinc-900/80">
                <td colspan="6" class="px-4 py-3">
                  <div class="flex flex-wrap items-center gap-2 text-xs">
                    <span class="font-semibold text-emerald-300">
                      Add tag(s) to
                      {{ snap.sourceName ?? snap.treeHash.slice(0, 10) }}:
                    </span>
                    <div class="flex items-center gap-1.5 ml-auto">
                      <input
                        v-model="inlineTagInput"
                        type="text"
                        placeholder="e.g. 1.2.0, 2026-01-15"
                        class="w-56 rounded bg-zinc-950 border border-zinc-700 px-2.5 py-1 text-xs text-zinc-100 focus:border-emerald-500 focus:outline-none"
                        @keyup.enter="submitTagEditor"
                      />
                      <button
                        type="button"
                        class="rounded bg-emerald-600 px-3 py-1 font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                        :disabled="busy || !inlineTagInput.trim()"
                        @click="submitTagEditor"
                      >
                        Add Tag
                      </button>
                      <button
                        type="button"
                        class="rounded bg-zinc-800 px-2.5 py-1 text-zinc-300 hover:bg-zinc-700"
                        @click="closeTagEditor"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { libraryManagementLink as sharedLibraryManagementLink } from "~/utils/library-management";
import {
  CasTaskRefresh,
  resolveUnavailableTaskAction,
} from "~/utils/cas-task-refresh";
import { casUploadErrorMessage } from "~/utils/cas-upload-error";
import {
  orderArchiveFiles,
  archiveSupportsPassword,
  ingestOptionsForTracks,
  type ArchiveIngestOptions,
  type ArchiveIngestDraft,
  type ArchiveUploadPart,
} from "~/utils/archive-parts";
import type { SerializeObject } from "nitropack";
import type { AdminFetchGameType } from "~/server/api/v1/admin/game/[id]/index.get";
import type { TaskMessage } from "~/server/internal/tasks";
import {
  taskDisplayState,
  type TaskSyncState,
} from "~/utils/task-subscriptions";
import type { CasMaintenanceProgress } from "~/utils/cas-maintenance-progress";

interface CasGameResponse {
  storage: { scope: "shared" | "per-game"; libraryId: string | null };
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
    isDefault: boolean;
    updatedAt: string;
    snapshots: Array<{
      treeHash: string;
      sortOrder: number;
      addedAt: string;
    }>;
  }>;
  tags: Array<{ name: string; treeHash: string; createdAt: string }>;
  stats: {
    storageScope?: "store" | "referenced";
    snapshotCount: number;
    objectCount: number;
    storedBytes: number;
    logicalBytes: number;
    recipeCounts: { whole: number; chunked: number; delta: number };
  };
  statsRefreshing?: boolean;
  statsProgress?: CasMaintenanceProgress | null;
  stagedUploads: Array<{
    uploadId: string;
    filename: string;
    sizeBytes: number;
    status: string;
    createdAt: string;
    parts: ArchiveUploadPart[] | null;
    options: ArchiveIngestOptions | null;
  }>;
}

const game = defineModel<SerializeObject<AdminFetchGameType>>({
  required: true,
});

const casState = ref<CasGameResponse | null>(null);
const trackNames = computed(() =>
  casState.value?.tracks.map((track) => track.name),
);
const { labels: taskLabels } = useTaskStatusText();
const { t: translate } = useI18n();
const loading = ref(true);
const busy = ref(false);
const errorMessage = ref<string | null>(null);
let statsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
const lastTaskId = ref<string | null>(null);
const lastTaskLabel = ref<string>("");
let taskPanelMounted = false;
const activeTaskHolder = shallowRef<{
  task: Ref<TaskMessage | undefined>;
  state: Ref<TaskSyncState>;
  message: Ref<string | undefined>;
  stop: () => void;
} | null>(null);
const activeTask = computed(() => activeTaskHolder.value?.task.value);
const taskSyncState = computed(
  () => activeTaskHolder.value?.state.value ?? "loading",
);
const taskSyncMessage = computed(() => activeTaskHolder.value?.message.value);
const taskViewState = computed(() =>
  taskDisplayState(activeTask.value, taskSyncState.value),
);
const isTaskRunning = computed(
  () => !!lastTaskId.value && taskViewState.value === "running",
);
const cancellingTask = ref(false);
const verifyConfirmation = ref<"verify" | "deep" | null>(null);
const showCleanupConfirm = ref(false);
const showRepackConfirm = ref(false);
const recentTaskLogs = computed(() => {
  const logs = activeTask.value?.log ?? [];
  return logs.slice(-50);
});
const taskRefresh = new CasTaskRefresh();
let recoveringTaskStatus = false;
let taskRestoredFromStorage = false;
let taskHadLiveSnapshot = false;

function clearStoredTask() {
  if (import.meta.client) {
    try {
      sessionStorage.removeItem(taskStorageKey());
    } catch {
      // sessionStorage unavailable
    }
  }
}

watch(activeTask, (task) => {
  if (task) taskHadLiveSnapshot = true;
});

watch(taskSyncState, (state) => {
  if (state === "disconnected") recoveringTaskStatus = true;
  if (state === "unavailable") {
    clearStoredTask();
    activeTaskHolder.value?.stop();
    const shouldRefresh = recoveringTaskStatus;
    recoveringTaskStatus = false;
    if (
      resolveUnavailableTaskAction({
        restoredFromStorage: taskRestoredFromStorage,
        hadLiveTask: taskHadLiveSnapshot,
      }) === "dismiss"
    ) {
      dismissTask();
    }
    if (shouldRefresh) void refreshState();
    return;
  }
  if (recoveringTaskStatus && state === "ready") {
    recoveringTaskStatus = false;
    void refreshState();
  }
});

function taskStorageKey(): string {
  return `drop_cas_active_task_${game.value.id}`;
}

const sharedCas = computed(() => casState.value?.storage.scope === "shared");
const libraryMaintenanceLink = computed(() =>
  sharedLibraryManagementLink(casState.value?.storage.libraryId ?? ""),
);

function attachTask(
  taskId: string,
  label: string,
  options?: { restored?: boolean },
) {
  activeTaskHolder.value?.stop();
  taskRestoredFromStorage = options?.restored ?? false;
  taskHadLiveSnapshot = false;
  lastTaskId.value = taskId;
  lastTaskLabel.value = label;
  activeTaskHolder.value = taskPanelMounted ? useTaskMonitor(taskId) : null;
  if (import.meta.client && !taskRestoredFromStorage) {
    try {
      sessionStorage.setItem(
        taskStorageKey(),
        JSON.stringify({ taskId, label }),
      );
    } catch {
      // sessionStorage unavailable
    }
  }
}

function dismissTask() {
  activeTaskHolder.value?.stop();
  taskRestoredFromStorage = false;
  taskHadLiveSnapshot = false;
  lastTaskId.value = null;
  lastTaskLabel.value = "";
  activeTaskHolder.value = null;
  clearStoredTask();
}

const { jobs: casUploadJobs, startArchiveUpload } = useCasUploads();
watch(
  () => ({
    gameId: game.value.id,
    active: { id: lastTaskId.value, task: activeTask.value },
    uploads: casUploadJobs.value.map(({ gameId, taskId, status }) => ({
      gameId,
      taskId,
      status,
    })),
  }),
  ({ gameId, active, uploads }) => {
    if (taskRefresh.observe(gameId, active, uploads)) void refreshState();
  },
);
const visibleStagedUploads = computed(() => {
  const uploads = casState.value?.stagedUploads ?? [];
  const activeIds = new Set(
    casUploadJobs.value
      .filter(
        (j) =>
          j.serverUploadId &&
          (j.status === "queued" ||
            j.status === "uploading" ||
            (j.status === "ingesting" &&
              (!j.taskId ||
                (j.taskId === lastTaskId.value &&
                  (taskViewState.value === "running" ||
                    taskViewState.value === "loading"))))),
      )
      .map((j) => j.serverUploadId),
  );
  return uploads.filter(
    (u) => u.status !== "ingesting" && !activeIds.has(u.uploadId),
  );
});

const resumeDrafts = reactive<Record<string, ArchiveIngestDraft>>({});
watch(
  () => casState.value?.stagedUploads,
  (uploads) => {
    if (!uploads) return;
    const present = new Set(uploads.map((upload) => upload.uploadId));
    for (const id of Object.keys(resumeDrafts))
      if (!present.has(id)) Reflect.deleteProperty(resumeDrafts, id);
    for (const upload of uploads)
      if (!resumeDrafts[upload.uploadId])
        resumeDrafts[upload.uploadId] = {
          track: upload.options?.track ?? "",
          tags: upload.options?.tags.join(", ") ?? "",
          password: "",
          advanceTrackHead: upload.options?.advanceTrackHead ?? false,
        };
  },
  { immediate: true },
);

const resumeFileInputRef = ref<HTMLInputElement | null>(null);
const pendingResumeTarget = ref<{
  uploadId: string;
  filename: string;
  sizeBytes: number;
  parts?: ArchiveUploadPart[] | null;
  options: ArchiveIngestOptions;
  password?: string;
} | null>(null);

function triggerResumeUpload(u: {
  uploadId: string;
  filename: string;
  sizeBytes: number;
  parts?: ArchiveUploadPart[] | null;
}) {
  const draft = resumeDrafts[u.uploadId]!;
  let options: ArchiveIngestOptions;
  try {
    options = ingestOptionsForTracks(draft, trackNames.value);
  } catch (error) {
    errorMessage.value = casUploadErrorMessage(error);
    return;
  }
  pendingResumeTarget.value = {
    ...u,
    options,
    password: draft.password || undefined,
  };
  if (resumeFileInputRef.value) {
    resumeFileInputRef.value.value = "";
    resumeFileInputRef.value.click();
  }
}

function onResumeFileSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  let files = Array.from(input.files ?? []);
  const target = pendingResumeTarget.value;
  pendingResumeTarget.value = null;
  if (!files.length || !target) return;
  try {
    if (target.parts) {
      files = orderArchiveFiles(
        files.map((file) => ({
          filename: file.name,
          totalSize: file.size,
          file,
        })),
      ).map((part) => part.file);
      if (
        files.length !== target.parts.length ||
        target.parts.some(
          (part) =>
            !files.some(
              (file) =>
                file.name === part.filename && file.size === part.totalSize,
            ),
        )
      )
        throw new Error(
          "Select every original part, with the original filenames and sizes.",
        );
    } else {
      if (files.length !== 1 || files[0]!.size < target.sizeBytes)
        throw new Error("Select the complete original archive file.");
      if (files[0]!.name !== target.filename) {
        if (
          !window.confirm(
            `The original archive is named "${target.filename}". Resume with this file? Its contents will be verified.`,
          )
        )
          return;
        files = [
          new File([files[0]!], target.filename, {
            lastModified: files[0]!.lastModified,
          }),
        ];
      }
    }
  } catch (error) {
    errorMessage.value = String(error);
    return;
  }
  errorMessage.value = null;
  const resumeJob = startArchiveUpload({
    gameId: game.value.id,
    gameName: game.value.mName,
    files,
    resumeParts: target.parts ?? undefined,
    password: target.password,
    resumeUploadId: target.uploadId,
    resumeOffset: target.sizeBytes,
    getTrack: () => target.options.track ?? "",
    getTags: () => target.options.tags,
    advanceTrackHead: target.options.advanceTrackHead,
    onIngestStarted: (taskId) => {
      attachTask(taskId, "CAS ingest task");
      void refreshState();
    },
  });
  watch(
    () => resumeJob.status,
    (st) => {
      if (st === "error" && resumeJob.error) {
        errorMessage.value = resumeJob.error;
      }
    },
  );
}

const pathDraft = ref<ArchiveIngestDraft>({
  track: "",
  tags: "",
  password: "",
  advanceTrackHead: false,
});
const ingestMode = ref<"path" | "upload">("upload");
const sourcePath = ref("");

type SortKey = "source" | "refs" | "files" | "size" | "ingested";
const sortKey = ref<SortKey>("ingested");
const sortDir = ref<"asc" | "desc">("desc");
const newTrackName = ref("");
const newTrackHash = ref("");
const activeTagHash = ref<string | null>(null);
const inlineTagInput = ref("");
const copiedHash = ref<string | null>(null);
const expandedTracks = ref<Record<string, boolean>>({});
const addTrackSnapSelection = ref<Record<string, string>>({});
const trackFilter = ref<string>("__all__");

function toggleTrackExpanded(trackName: string) {
  expandedTracks.value = {
    ...expandedTracks.value,
    [trackName]: !expandedTracks.value[trackName],
  };
}

function snapshotLabel(treeHash: string): string {
  const found = snapshotOptions.value.find((s) => s.treeHash === treeHash);
  return found ? found.label : `${treeHash.slice(0, 12)}…`;
}

function availableSnapshotsForTrack(trackName: string) {
  if (!casState.value) return [];
  const track = casState.value.tracks.find((t) => t.name === trackName);
  const memberSet = new Set((track?.snapshots ?? []).map((s) => s.treeHash));
  return snapshotSelectOptions.value.filter((opt) => !memberSet.has(opt.value));
}

async function addSnapshotToTrack(trackName: string) {
  const treeHash = addTrackSnapSelection.value[trackName];
  if (!treeHash) return;
  busy.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/tracks/${encodeURIComponent(trackName)}/snapshots`,
      { method: "POST", body: { treeHash, setAsHead: false } },
    );
    addTrackSnapSelection.value[trackName] = "";
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function removeSnapshotFromTrack(trackName: string, treeHash: string) {
  busy.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/tracks/${encodeURIComponent(trackName)}/snapshots/${encodeURIComponent(treeHash)}`,
      { method: "DELETE" },
    );
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function moveTrackSnapshot(
  trackName: string,
  idx: number,
  delta: -1 | 1,
) {
  if (!casState.value) return;
  const track = casState.value.tracks.find((t) => t.name === trackName);
  if (!track) return;
  const targetIdx = idx + delta;
  if (targetIdx < 0 || targetIdx >= track.snapshots.length) return;
  const hashes = track.snapshots.map((s) => s.treeHash);
  const [moved] = hashes.splice(idx, 1);
  hashes.splice(targetIdx, 0, moved);

  busy.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/tracks/${encodeURIComponent(trackName)}/order`,
      { method: "PUT", body: { treeHashes: hashes } },
    );
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

const sortedSnapshots = computed(() => {
  if (!casState.value) return [];
  const headTracksByHash = new Map<string, string[]>();
  const memberTracksByHash = new Map<string, string[]>();
  for (const t of casState.value.tracks) {
    const headArr = headTracksByHash.get(t.headTreeHash) ?? [];
    headArr.push(t.name);
    headTracksByHash.set(t.headTreeHash, headArr);

    for (const member of t.snapshots ?? []) {
      if (member.treeHash === t.headTreeHash) continue;
      const mArr = memberTracksByHash.get(member.treeHash) ?? [];
      if (!mArr.includes(t.name)) mArr.push(t.name);
      memberTracksByHash.set(member.treeHash, mArr);
    }
  }
  const tagsByHash = new Map<string, string[]>();
  for (const t of casState.value.tags) {
    const arr = tagsByHash.get(t.treeHash) ?? [];
    arr.push(t.name);
    tagsByHash.set(t.treeHash, arr);
  }

  let enriched = casState.value.snapshots.map((s) => ({
    ...s,
    tracks: (headTracksByHash.get(s.treeHash) ?? []).slice().sort(),
    memberTracks: (memberTracksByHash.get(s.treeHash) ?? []).slice().sort(),
    tags: (tagsByHash.get(s.treeHash) ?? []).slice().sort(),
  }));

  if (trackFilter.value === "__unassigned__") {
    enriched = enriched.filter(
      (s) => s.tracks.length === 0 && s.memberTracks.length === 0,
    );
  } else if (trackFilter.value !== "__all__") {
    const activeTrack = casState.value.tracks.find(
      (t) => t.name === trackFilter.value,
    );
    const orderIndex = new Map<string, number>();
    (activeTrack?.snapshots ?? []).forEach((m, i) =>
      orderIndex.set(m.treeHash, i),
    );
    enriched = enriched.filter((s) => orderIndex.has(s.treeHash));
    if (sortKey.value === "ingested" && sortDir.value === "desc") {
      return enriched.sort(
        (a, b) =>
          (orderIndex.get(a.treeHash) ?? 9999) -
          (orderIndex.get(b.treeHash) ?? 9999),
      );
    }
  }

  const dir = sortDir.value === "asc" ? 1 : -1;
  return enriched.sort((a, b) => {
    switch (sortKey.value) {
      case "source":
        return (
          (a.sourceName ?? a.treeHash).localeCompare(
            b.sourceName ?? b.treeHash,
            undefined,
            { numeric: true, sensitivity: "base" },
          ) * dir
        );
      case "refs": {
        const aKey = [...a.tracks, ...a.tags].join(",") || "\uffff";
        const bKey = [...b.tracks, ...b.tags].join(",") || "\uffff";
        const countDiff =
          a.tracks.length + a.tags.length - (b.tracks.length + b.tags.length);
        if (countDiff !== 0) return countDiff * dir;
        return (
          aKey.localeCompare(bKey, undefined, {
            numeric: true,
            sensitivity: "base",
          }) * dir
        );
      }
      case "files":
        return (a.fileCount - b.fileCount) * dir;
      case "size":
        return (a.totalSize - b.totalSize) * dir;
      case "ingested":
      default:
        return (
          (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) *
          dir
        );
    }
  });
});

function toggleSort(key: SortKey) {
  if (sortKey.value === key) {
    sortDir.value = sortDir.value === "asc" ? "desc" : "asc";
  } else {
    sortKey.value = key;
    sortDir.value = key === "source" ? "asc" : "desc";
  }
}

function sortIndicator(key: SortKey): string {
  if (sortKey.value !== key) return "⇅";
  return sortDir.value === "asc" ? "▲" : "▼";
}

const snapshotOptions = computed(() => {
  if (!casState.value) return [];
  return casState.value.snapshots.map((s) => {
    const tags = casState
      .value!.tags.filter((t) => t.treeHash === s.treeHash)
      .map((t) => t.name)
      .sort();
    const prefix = tags.length > 0 ? `[${tags.join(", ")}] ` : "";
    const source = s.sourceName ?? "Unnamed snapshot";
    return {
      treeHash: s.treeHash,
      label: `${prefix}${source} (${s.treeHash.slice(0, 10)})`,
    };
  });
});

const snapshotSelectOptions = computed(() =>
  snapshotOptions.value.map((s) => ({
    value: s.treeHash,
    label: s.label,
  })),
);

function toggleTagEditor(treeHash: string) {
  if (activeTagHash.value === treeHash) {
    closeTagEditor();
    return;
  }
  activeTagHash.value = treeHash;
  inlineTagInput.value = "";
}

function closeTagEditor() {
  activeTagHash.value = null;
  inlineTagInput.value = "";
}

async function copyHash(treeHash: string) {
  try {
    await navigator.clipboard.writeText(treeHash);
    copiedHash.value = treeHash;
    setTimeout(() => {
      if (copiedHash.value === treeHash) copiedHash.value = null;
    }, 1500);
  } catch {
    // clipboard unavailable
  }
}

const dedupPercent = computed(() => {
  if (!casState.value || casState.value.stats.logicalBytes <= 0) return "0.0%";
  return `${(
    (casState.value.stats.storedBytes / casState.value.stats.logicalBytes) *
    100
  ).toFixed(1)}%`;
});

const statsProgressText = computed(() => {
  if (!casState.value?.statsRefreshing) return "";
  const progress = casState.value.statsProgress;
  if (!progress) return translate("casStorage.measuring");
  const labelMap: Record<string, string> = {
    "stats.refs": translate("casMaintenance.statsRefs"),
    "stats.recipes": translate("casMaintenance.statsRecipes"),
    "stats.objects": translate("casMaintenance.statsObjects"),
    "stats.save": translate("casMaintenance.statsSave"),
  };
  const label = labelMap[progress.phase] ?? translate("casStorage.measuring");
  if (progress.total !== null && progress.total > 0) {
    return `${label} · ${translate("casMaintenance.countOfTotal", {
      done: progress.completed.toLocaleString(),
      total: progress.total.toLocaleString(),
    })}`;
  }
  if (progress.completed > 0) {
    return `${label} · ${translate("casMaintenance.countProcessed", {
      count: progress.completed.toLocaleString(),
    })}`;
  }
  return label;
});

function formatBytes(bytes: number): string {
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  const kib = 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(2)} GiB`;
  if (bytes >= mib) return `${(bytes / mib).toFixed(2)} MiB`;
  if (bytes >= kib) return `${(bytes / kib).toFixed(2)} KiB`;
  return `${bytes} B`;
}

function clearStatsRefreshTimer() {
  if (statsRefreshTimer !== null) {
    clearTimeout(statsRefreshTimer);
    statsRefreshTimer = null;
  }
}

async function refreshState(options?: { silent?: boolean }) {
  const silent = options?.silent ?? false;
  clearStatsRefreshTimer();
  if (!silent) {
    loading.value = true;
    errorMessage.value = null;
  }
  try {
    const data = await $fetch<CasGameResponse>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}?stats=async`,
    );
    casState.value = data;
    if (data.snapshots.length > 0 && !newTrackHash.value) {
      newTrackHash.value = data.snapshots[0].treeHash;
    }
    if (data.statsRefreshing && taskPanelMounted) {
      statsRefreshTimer = setTimeout(() => {
        void refreshState({ silent: true });
      }, 1000);
    }
  } catch (err: unknown) {
    if (!silent) {
      errorMessage.value = String(err);
    }
  } finally {
    if (!silent) {
      loading.value = false;
    }
  }
}

async function startIngest() {
  errorMessage.value = null;
  busy.value = true;
  try {
    const options = ingestOptionsForTracks(pathDraft.value, trackNames.value);

    const { taskId } = await $fetch<{ taskId: string }>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/ingest`,
      {
        method: "POST",
        body: {
          sourcePath: sourcePath.value.trim(),
          password: pathDraft.value.password || undefined,
          ...options,
        },
      },
    );
    attachTask(taskId, "CAS ingest task");
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function assignTrack(name: string, treeHash: string) {
  const trimmed = name.trim();
  if (!trimmed || !treeHash) return;
  busy.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/tracks`,
      {
        method: "POST",
        body: { name: trimmed, treeHash },
      },
    );
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function onTrackTargetChange(trackName: string, treeHash: string) {
  await assignTrack(trackName, treeHash);
}

async function createTrack() {
  if (!newTrackName.value.trim() || !newTrackHash.value) return;
  await assignTrack(newTrackName.value, newTrackHash.value);
  newTrackName.value = "";
}

async function setDefaultTrack(name: string) {
  busy.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/tracks/${encodeURIComponent(name)}/default`,
      { method: "POST" },
    );
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function removeTrack(name: string) {
  busy.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/tracks/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function submitTagEditor() {
  if (!activeTagHash.value) return;
  const names = inlineTagInput.value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 0) return;
  busy.value = true;
  errorMessage.value = null;
  try {
    for (const name of names) {
      await $fetch(
        `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/tags`,
        {
          method: "POST",
          body: { name, treeHash: activeTagHash.value },
        },
      );
    }
    closeTagEditor();
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function removeTag(name: string) {
  busy.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/tags/${encodeURIComponent(name)}`,
      { method: "DELETE" },
    );
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function triggerRepack() {
  showRepackConfirm.value = false;
  busy.value = true;
  errorMessage.value = null;
  try {
    const { taskId } = await $fetch<{ taskId: string }>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/repack`,
      { method: "POST" },
    );
    attachTask(taskId, "CAS storage optimization (repack)");
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

function toggleVerifyConfirmation(mode: "verify" | "deep") {
  verifyConfirmation.value = verifyConfirmation.value === mode ? null : mode;
  showCleanupConfirm.value = false;
  showRepackConfirm.value = false;
}

async function triggerVerify(deep: boolean) {
  if (busy.value || !verifyConfirmation.value) return;
  busy.value = true;
  errorMessage.value = null;
  try {
    const { taskId } = await $fetch<{ taskId: string }>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/verify`,
      { method: "POST", body: { deep } },
    );
    verifyConfirmation.value = null;
    attachTask(taskId, deep ? "CAS deep verify task" : "CAS verify task");
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function cancelActiveTask() {
  if (!lastTaskId.value) return;
  cancellingTask.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/tasks/${encodeURIComponent(lastTaskId.value)}/cancel`,
      { method: "POST" },
    );
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    cancellingTask.value = false;
  }
}

async function deleteSnapshot(snap: {
  treeHash: string;
  sourceName: string | null;
  tracks: string[];
  tags: string[];
}) {
  const refNote =
    snap.tracks.length > 0 || snap.tags.length > 0
      ? `\n\nThis will also remove attached refs: ${[...snap.tracks.map((t) => `track:${t}`), ...snap.tags.map((t) => `tag:${t}`)].join(", ")}.`
      : "";
  if (
    !window.confirm(
      `Delete snapshot "${snap.sourceName ?? snap.treeHash.slice(0, 12)}"?${refNote}\n\n${sharedCas.value ? "Run library cleanup in Library Sources" : "Run Clean Up Unused Data"} afterwards to reclaim orphaned chunks.`,
    )
  ) {
    return;
  }
  busy.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/snapshots/${encodeURIComponent(snap.treeHash)}`,
      { method: "DELETE" },
    );
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function confirmCleanup() {
  showCleanupConfirm.value = false;
  await triggerGc();
}

async function triggerGc() {
  busy.value = true;
  errorMessage.value = null;
  try {
    const { taskId } = await $fetch<{ taskId: string }>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/gc`,
      { method: "POST" },
    );
    attachTask(taskId, "Clean up unused CAS data");
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function resumeStagedUpload(uploadId: string) {
  busy.value = true;
  errorMessage.value = null;
  try {
    const draft = resumeDrafts[uploadId]!;
    const options = ingestOptionsForTracks(draft, trackNames.value);
    const { taskId } = await $fetch<{ taskId: string }>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/ingest`,
      {
        method: "POST",
        body: {
          uploadId,
          password: draft.password || undefined,
          ...options,
          track: options.track ?? "",
        },
      },
    );
    attachTask(taskId, "Resumed CAS ingest task");
    void refreshState({ silent: true });
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

async function discardStagedUpload(uploadId: string, filename: string) {
  if (
    !window.confirm(
      `Permanently delete staged archive "${filename}"? Make sure you still have another copy if needed.`,
    )
  ) {
    return;
  }
  busy.value = true;
  errorMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/uploads/${encodeURIComponent(uploadId)}`,
      { method: "DELETE" },
    );
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    busy.value = false;
  }
}

onMounted(() => {
  taskPanelMounted = true;
  void refreshState();
  try {
    const raw = sessionStorage.getItem(taskStorageKey());
    if (raw) {
      const saved = JSON.parse(raw) as { taskId?: string; label?: string };
      if (saved.taskId) {
        attachTask(saved.taskId, saved.label ?? "CAS task", { restored: true });
      }
    }
  } catch {
    // ignore invalid sessionStorage entry
  }
});
onUnmounted(() => {
  taskPanelMounted = false;
  clearStatsRefreshTimer();
  activeTaskHolder.value?.stop();
});
</script>
