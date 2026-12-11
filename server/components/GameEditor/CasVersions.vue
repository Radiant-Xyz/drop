<template>
  <div class="p-6 max-w-6xl w-full mx-auto space-y-6 text-zinc-100">
    <!-- Header & Maintenance Actions -->
    <div class="flex flex-wrap items-center justify-between gap-4">
      <div>
        <h2 class="text-xl font-bold font-display">
          Versions &amp; Deduplication
        </h2>
        <p class="text-sm text-zinc-400">
          Throw any full game folder or .zip snapshot in, assign tracks and tags,
          and let Drop deduplicate and cross-patch automatically.
        </p>
      </div>
      <div class="flex flex-wrap gap-2">
        <button
          type="button"
          class="inline-flex items-center gap-1.5 rounded-md bg-zinc-800 px-3 py-1.5 text-sm font-semibold hover:bg-zinc-700 disabled:opacity-50"
          :disabled="busy || loading"
          @click="refreshState"
        >
          <span
            v-if="loading"
            class="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-zinc-400 border-t-white"
            aria-hidden="true"
          />
          {{ loading ? "Loading…" : "Refresh" }}
        </button>
        <button
          type="button"
          class="rounded-md bg-zinc-800 px-3 py-1.5 text-sm font-semibold hover:bg-zinc-700 disabled:opacity-50"
          :disabled="busy"
          @click="triggerVerify(false)"
        >
          Verify
        </button>
        <button
          type="button"
          class="rounded-md bg-zinc-800 px-3 py-1.5 text-sm font-semibold hover:bg-zinc-700 disabled:opacity-50"
          :disabled="busy"
          @click="triggerVerify(true)"
        >
          Deep Verify
        </button>
        <button
          type="button"
          class="rounded-md bg-amber-700/80 px-3 py-1.5 text-sm font-semibold hover:bg-amber-600 disabled:opacity-50"
          :disabled="busy"
          @click="showCleanupConfirm = !showCleanupConfirm"
        >
          Clean Up Unused Data
        </button>
      </div>
    </div>

    <!-- Clean Up Unused Data Confirmation Panel -->
    <div
      v-if="showCleanupConfirm"
      class="rounded-lg border border-amber-600/80 bg-amber-950/35 p-4 space-y-3 text-sm"
    >
      <div class="space-y-1">
        <h3 class="font-semibold text-amber-200">
          Clean Up Unused Storage Data?
        </h3>
        <p class="text-xs text-zinc-300 leading-relaxed">
          This scans the game&rsquo;s CAS store and reclaims
          <strong>orphaned chunks, recipes, and leftover temporary files</strong>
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
            v-else
            class="inline-flex h-2.5 w-2.5 shrink-0 rounded-full bg-blue-400 animate-pulse"
            aria-hidden="true"
          />
          <span class="text-sm font-semibold text-zinc-100 truncate">
            {{ activeTask?.name || lastTaskLabel }}
          </span>
          <span class="text-xs text-zinc-400 shrink-0">
            <template v-if="activeTask?.success">Completed</template>
            <template v-else-if="activeTask?.error">Failed</template>
            <template v-else>Running&hellip;</template>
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

      <ProgressBar :percentage="activeTask?.progress ?? 0" />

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
          <div class="flex gap-2">
            <button
              v-if="u.status === 'uploading'"
              type="button"
              class="rounded bg-blue-600 px-3 py-1 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
              :disabled="busy || Boolean(activeGameUpload)"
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
        accept=".zip"
        class="hidden"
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
        <div class="text-xs text-zinc-500 mt-1">Across all snapshots</div>
      </div>
      <div class="rounded-lg bg-zinc-950 border border-zinc-800 p-4">
        <div class="text-xs uppercase text-zinc-400">Stored on Disk</div>
        <div class="text-2xl font-bold mt-1 text-emerald-400">
          {{ formatBytes(casState.stats.storedBytes) }}
        </div>
        <div class="text-xs text-zinc-500 mt-1">
          {{ dedupPercent }} of logical raw
        </div>
      </div>
      <div class="rounded-lg bg-zinc-950 border border-zinc-800 p-4">
        <div class="text-xs uppercase text-zinc-400">Recipes</div>
        <div class="text-sm font-semibold mt-2 space-y-0.5 text-zinc-300">
          <div>Whole: {{ casState.stats.recipeCounts.whole }}</div>
          <div>FastCDC: {{ casState.stats.recipeCounts.chunked }}</div>
          <div>Delta: {{ casState.stats.recipeCounts.delta }}</div>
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
            Upload Archive (.zip)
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
        <label class="block text-xs text-zinc-400"
          >Path on Drop server (folder or .zip archive)</label
        >
        <input
          v-model="sourcePath"
          type="text"
          placeholder="/path/to/game-build-or-archive.zip"
          class="w-full rounded-md bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-zinc-100 focus:border-blue-500 focus:outline-none"
        />
      </div>

      <div v-else class="space-y-2">
        <label class="block text-xs text-zinc-400"
          >Select game archive (.zip) to upload first, then ingest in the
          background</label
        >
        <input
          type="file"
          accept=".zip"
          class="block w-full text-sm text-zinc-300 file:mr-4 file:rounded-md file:border-0 file:bg-zinc-800 file:px-3 file:py-2 file:text-sm file:font-semibold file:text-zinc-100 hover:file:bg-zinc-700"
          @change="onFileSelected"
        />
        <div v-if="activeGameUpload" class="space-y-1">
          <div class="flex justify-between text-xs text-zinc-400">
            <span>
              Uploading {{ activeGameUpload.filename }} to staging (you can
              safely navigate within the admin panel)&hellip;
            </span>
            <span>{{ activeGameUpload.progress.toFixed(1) }}%</span>
          </div>
          <div class="w-full h-2 rounded bg-zinc-800 overflow-hidden">
            <div
              class="h-full bg-blue-500 transition-all"
              :style="{ width: `${activeGameUpload.progress}%` }"
            />
          </div>
        </div>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
        <div>
          <label class="block text-xs text-zinc-400 mb-1"
            >Release Track / Branch (optional)</label
          >
          <input
            v-model="ingestTrack"
            type="text"
            placeholder="e.g. main, beta, nightly"
            class="w-full rounded-md bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-zinc-100"
          />
        </div>
        <div>
          <label class="block text-xs text-zinc-400 mb-1"
            >Tags / Version Strings (comma-separated, optional)</label
          >
          <input
            v-model="ingestTags"
            type="text"
            placeholder="e.g. 1.2.0, 2026-01-15"
            class="w-full rounded-md bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-zinc-100"
          />
        </div>
      </div>

      <div class="flex justify-end">
        <button
          type="button"
          class="rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
          :disabled="busy || (ingestMode === 'path' ? !sourcePath.trim() : !selectedFile)"
          @click="startIngest"
        >
          {{
            ingestMode === "upload"
              ? "Upload & Start Ingest Task"
              : "Start Ingest Task"
          }}
        </button>
      </div>
    </div>

    <!-- Release Tracks (1-to-1 Channel Assignment) -->
    <div
      v-if="casState && casState.snapshots.length > 0"
      class="rounded-lg bg-zinc-950 border border-zinc-800 p-4 space-y-3"
    >
      <div>
        <h3 class="text-base font-semibold">Release Tracks</h3>
        <p class="text-xs text-zinc-400">
          Each track points to one active snapshot. Clients subscribed to a
          track automatically update when you switch its target.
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
          class="flex flex-wrap sm:flex-nowrap items-center gap-2 rounded bg-zinc-900/70 border border-zinc-800 px-3 py-2 text-sm"
        >
          <span
            class="shrink-0 inline-flex items-center rounded-full bg-blue-600/20 border border-blue-500/40 px-2.5 py-0.5 text-xs font-semibold text-blue-300 min-w-20 justify-center"
          >
            {{ track.name }}
          </span>
          <span class="text-zinc-500 text-xs shrink-0">&rarr;</span>
          <select
            :value="track.headTreeHash"
            :disabled="busy"
            class="min-w-0 flex-1 max-w-full rounded bg-zinc-950 border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-100 focus:border-blue-500 focus:outline-none disabled:opacity-50"
            @change="
              onTrackTargetChange(
                track.name,
                ($event.target as HTMLSelectElement).value,
              )
            "
          >
            <option
              v-for="s in snapshotOptions"
              :key="s.treeHash"
              :value="s.treeHash"
            >
              {{ s.label }}
            </option>
          </select>
          <button
            type="button"
            class="shrink-0 rounded px-2 py-1 text-xs text-red-400 hover:bg-red-950/60 hover:text-red-300 disabled:opacity-50"
            :disabled="busy"
            @click="removeTrack(track.name)"
          >
            Delete
          </button>
        </div>
      </div>

      <!-- Create New Track -->
      <div class="flex flex-wrap gap-2 pt-2 border-t border-zinc-800">
        <input
          v-model="newTrackName"
          type="text"
          placeholder="New track name (e.g. main, beta)"
          class="min-w-40 flex-1 rounded bg-zinc-900 border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-100 focus:border-blue-500 focus:outline-none"
          @keyup.enter="createTrack"
        />
        <select
          v-model="newTrackHash"
          class="min-w-0 flex-1 max-w-full rounded bg-zinc-900 border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-100 focus:border-blue-500 focus:outline-none"
        >
          <option
            v-for="s in snapshotOptions"
            :key="s.treeHash"
            :value="s.treeHash"
          >
            {{ s.label }}
          </option>
        </select>
        <button
          type="button"
          class="shrink-0 rounded bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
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
      <div>
        <h3 class="text-base font-semibold">Snapshots &amp; Tags</h3>
        <p class="text-xs text-zinc-400">
          Click column headers to sort. Use the fixed
          <strong>+ Tag</strong> button on the right to attach version tags to
          any snapshot.
        </p>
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
                    <!-- Read-only Track Indicators -->
                    <span
                      v-for="trackName in snap.tracks"
                      :key="`track-${trackName}`"
                      class="inline-flex items-center rounded-full bg-blue-600/15 border border-blue-500/35 px-2 py-0.5 text-[11px] font-medium text-blue-300"
                      :title="`Active release track '${trackName}' points here (manage in Release Tracks above)`"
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
                      v-if="snap.tracks.length === 0 && snap.tags.length === 0"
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
              <tr
                v-if="activeTagHash === snap.treeHash"
                class="bg-zinc-900/80"
              >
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

    <!-- Launch Options & Platforms -->
    <div
      v-if="casState"
      class="rounded-lg bg-zinc-950 border border-zinc-800 p-5 space-y-4"
    >
      <div class="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h3 class="text-base font-semibold">Launch Options &amp; Platforms</h3>
          <p class="text-xs text-zinc-400 mt-0.5">
            Define how desktop clients launch this game and which platforms appear
            in the Store. Configured once per game and carried across updates.
          </p>
        </div>
        <button
          type="button"
          class="rounded-md bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-50"
          :disabled="savingLaunches || !launchesDirty"
          @click="saveLaunches"
        >
          {{ savingLaunches ? "Saving..." : "Save Launch Options" }}
        </button>
      </div>

      <div
        v-if="launchSavedMessage"
        class="rounded border border-emerald-700/60 bg-emerald-950/40 px-3 py-2 text-xs text-emerald-200"
      >
        {{ launchSavedMessage }}
      </div>

      <div v-if="launchDrafts.length === 0" class="text-xs text-zinc-500">
        No launch options configured yet. Add one below so players can click Play
        in the desktop client.
      </div>

      <div v-else class="space-y-2">
        <div
          v-for="(entry, idx) in launchDrafts"
          :key="entry.launchId"
          class="grid grid-cols-1 md:grid-cols-12 gap-2 items-center rounded-md bg-zinc-900/70 border border-zinc-800 p-3"
        >
          <div class="md:col-span-2">
            <label class="block text-[11px] text-zinc-400 mb-1">Label</label>
            <input
              v-model="entry.name"
              type="text"
              placeholder="Play"
              class="w-full rounded bg-zinc-950 border border-zinc-700 px-2 py-1 text-xs text-zinc-100"
              @input="launchesDirty = true"
            />
          </div>
          <div class="md:col-span-2">
            <label class="block text-[11px] text-zinc-400 mb-1">Platform</label>
            <select
              v-model="entry.platform"
              class="w-full rounded bg-zinc-950 border border-zinc-700 px-2 py-1 text-xs text-zinc-100"
              @change="launchesDirty = true"
            >
              <option value="Windows">Windows</option>
              <option value="Linux">Linux</option>
              <option value="macOS">macOS</option>
            </select>
          </div>
          <div class="md:col-span-5">
            <label class="block text-[11px] text-zinc-400 mb-1">
              Executable Path (relative to install folder)
            </label>
            <input
              v-model="entry.command"
              type="text"
              placeholder="e.g. Game.exe or start.sh"
              class="w-full rounded bg-zinc-950 border border-zinc-700 px-2 py-1 text-xs font-mono text-zinc-100"
              @input="launchesDirty = true"
            />
          </div>
          <div class="md:col-span-2">
            <label class="block text-[11px] text-zinc-400 mb-1">
              UMU ID (optional)
            </label>
            <input
              v-model="entry.umuIdOverride"
              type="text"
              placeholder="e.g. umu-..."
              class="w-full rounded bg-zinc-950 border border-zinc-700 px-2 py-1 text-xs text-zinc-100"
              @input="launchesDirty = true"
            />
          </div>
          <div class="md:col-span-1 flex justify-end pt-4 md:pt-4">
            <button
              type="button"
              class="rounded bg-red-900/60 px-2 py-1 text-xs text-red-200 hover:bg-red-800/80"
              @click="removeLaunchDraft(idx)"
            >
              Remove
            </button>
          </div>
        </div>
      </div>

      <!-- Quick Add Row -->
      <div class="flex flex-wrap items-center gap-2 pt-1">
        <select
          v-if="casState.detectedExecutables.length > 0"
          v-model="selectedDetectedExe"
          class="rounded bg-zinc-900 border border-zinc-700 px-2.5 py-1.5 text-xs text-zinc-200 max-w-md"
        >
          <option value="">Pick detected executable from latest snapshot...</option>
          <option
            v-for="exe in casState.detectedExecutables"
            :key="exe"
            :value="exe"
          >
            {{ exe }}
          </option>
        </select>
        <button
          type="button"
          class="rounded bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-zinc-100 ring-1 ring-inset ring-zinc-700 hover:bg-zinc-700"
          @click="addLaunchDraft"
        >
          + Add Launch Option
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { SerializeObject } from "nitropack";
import type { AdminFetchGameType } from "~/server/api/v1/admin/game/[id]/index.get";
import type { TaskMessage } from "~/server/internal/tasks";

interface CasGameResponse {
  snapshots: Array<{
    treeHash: string;
    sourceName: string | null;
    totalSize: number;
    fileCount: number;
    createdAt: string;
  }>;
  tracks: Array<{ name: string; headTreeHash: string; updatedAt: string }>;
  tags: Array<{ name: string; treeHash: string; createdAt: string }>;
  stats: {
    snapshotCount: number;
    objectCount: number;
    storedBytes: number;
    logicalBytes: number;
    recipeCounts: { whole: number; chunked: number; delta: number };
  };
  stagedUploads: Array<{
    uploadId: string;
    filename: string;
    sizeBytes: number;
    status: string;
    createdAt: string;
  }>;
  launches: Array<{
    launchId: string;
    name: string;
    command: string;
    platform: "Windows" | "Linux" | "macOS";
    umuIdOverride: string | null;
  }>;
  detectedExecutables: string[];
}

const game = defineModel<SerializeObject<AdminFetchGameType>>({
  required: true,
});

const casState = ref<CasGameResponse | null>(null);
const loading = ref(true);
const busy = ref(false);
const errorMessage = ref<string | null>(null);
const lastTaskId = ref<string | null>(null);
const lastTaskLabel = ref<string>("");
const activeTaskHolder = shallowRef<{
  task: Ref<TaskMessage | undefined>;
} | null>(null);
const activeTask = computed(() => activeTaskHolder.value?.task.value);
const isTaskRunning = computed(
  () =>
    !!lastTaskId.value &&
    !activeTask.value?.success &&
    !activeTask.value?.error,
);
const cancellingTask = ref(false);
const showCleanupConfirm = ref(false);
const launchDrafts = ref<
  Array<{
    launchId: string;
    name: string;
    command: string;
    platform: "Windows" | "Linux" | "macOS";
    umuIdOverride: string;
  }>
>([]);
const launchesDirty = ref(false);
const savingLaunches = ref(false);
const launchSavedMessage = ref<string | null>(null);
const selectedDetectedExe = ref("");

watch(
  () => casState.value?.launches,
  (launches) => {
    if (!launches || launchesDirty.value) return;
    launchDrafts.value = launches.map((l) => ({
      launchId: l.launchId,
      name: l.name,
      command: l.command,
      platform: l.platform,
      umuIdOverride: l.umuIdOverride ?? "",
    }));
  },
  { immediate: true },
);

function addLaunchDraft() {
  const exe = selectedDetectedExe.value.trim();
  const lower = exe.toLowerCase();
  const platform: "Windows" | "Linux" | "macOS" = lower.endsWith(".exe")
    ? "Windows"
    : lower.endsWith(".sh") ||
        lower.endsWith(".x86_64") ||
        lower.endsWith(".appimage")
      ? "Linux"
      : "Windows";
  launchDrafts.value.push({
    launchId: crypto.randomUUID(),
    name: launchDrafts.value.length === 0 ? "Play" : "Launch",
    command: exe,
    platform,
    umuIdOverride: "",
  });
  selectedDetectedExe.value = "";
  launchesDirty.value = true;
  launchSavedMessage.value = null;
}

function removeLaunchDraft(idx: number) {
  launchDrafts.value.splice(idx, 1);
  launchesDirty.value = true;
  launchSavedMessage.value = null;
}

async function saveLaunches() {
  savingLaunches.value = true;
  errorMessage.value = null;
  launchSavedMessage.value = null;
  try {
    await $fetch(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/launches`,
      {
        method: "PUT",
        body: {
          launches: launchDrafts.value.map((l) => ({
            launchId: l.launchId,
            name: l.name.trim() || "Play",
            command: l.command.trim(),
            platform: l.platform,
            umuIdOverride: l.umuIdOverride.trim() || null,
          })),
        },
      },
    );
    launchesDirty.value = false;
    launchSavedMessage.value =
      "Launch options saved and synced to connected clients.";
    await refreshState();
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    savingLaunches.value = false;
  }
}
const recentTaskLogs = computed(() => {
  const logs = activeTask.value?.log ?? [];
  return logs.slice(-50);
});
const refreshedTaskIds = new Set<string>();

function taskStorageKey(): string {
  return `drop_cas_active_task_${game.value.id}`;
}

function attachTask(taskId: string, label: string) {
  lastTaskId.value = taskId;
  lastTaskLabel.value = label;
  activeTaskHolder.value = { task: useTask(taskId) };
  if (import.meta.client) {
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
  lastTaskId.value = null;
  lastTaskLabel.value = "";
  activeTaskHolder.value = null;
  if (import.meta.client) {
    try {
      sessionStorage.removeItem(taskStorageKey());
    } catch {
      // sessionStorage unavailable
    }
  }
}

watch(
  () => activeTask.value?.success,
  (succeeded) => {
    if (succeeded && lastTaskId.value && !refreshedTaskIds.has(lastTaskId.value)) {
      refreshedTaskIds.add(lastTaskId.value);
      void refreshState();
    }
  },
);

const { jobs: casUploadJobs, startArchiveUpload } = useCasUploads();
const activeGameUpload = computed(() =>
  casUploadJobs.value.find(
    (j) => j.gameId === game.value.id && j.status === "uploading",
  ),
);

const visibleStagedUploads = computed(() => {
  const uploads = casState.value?.stagedUploads ?? [];
  const activeIds = new Set(
    casUploadJobs.value
      .filter((j) => j.status === "uploading" && j.serverUploadId)
      .map((j) => j.serverUploadId),
  );
  return uploads.filter((u) => !activeIds.has(u.uploadId));
});

const resumeFileInputRef = ref<HTMLInputElement | null>(null);
const pendingResumeTarget = ref<{
  uploadId: string;
  filename: string;
  sizeBytes: number;
} | null>(null);

function triggerResumeUpload(u: {
  uploadId: string;
  filename: string;
  sizeBytes: number;
}) {
  pendingResumeTarget.value = u;
  if (resumeFileInputRef.value) {
    resumeFileInputRef.value.value = "";
    resumeFileInputRef.value.click();
  }
}

function onResumeFileSelected(e: Event) {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  const target = pendingResumeTarget.value;
  pendingResumeTarget.value = null;
  if (!file || !target) return;

  if (file.size < target.sizeBytes) {
    errorMessage.value = `Selected file (${formatBytes(file.size)}) is smaller than the partial upload on disk (${formatBytes(target.sizeBytes)}). Please select the original '${target.filename}'.`;
    return;
  }
  if (file.name !== target.filename) {
    const proceed = window.confirm(
      `Selected file is named "${file.name}", while the partial upload is "${target.filename}". Continue resuming anyway? (The server will still verify the file matches.)`,
    );
    if (!proceed) return;
  }

  errorMessage.value = null;
  const resumeJob = startArchiveUpload({
    gameId: game.value.id,
    gameName: game.value.mName,
    file,
    resumeUploadId: target.uploadId,
    resumeOffset: target.sizeBytes,
    getTrack: () => ingestTrack.value,
    getTags: () =>
      ingestTags.value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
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

const ingestMode = ref<"path" | "upload">("upload");
const sourcePath = ref("");
const selectedFile = ref<File | null>(null);
const ingestTrack = ref("");
const ingestTags = ref("");

type SortKey = "source" | "refs" | "files" | "size" | "ingested";
const sortKey = ref<SortKey>("ingested");
const sortDir = ref<"asc" | "desc">("desc");
const newTrackName = ref("");
const newTrackHash = ref("");
const activeTagHash = ref<string | null>(null);
const inlineTagInput = ref("");
const copiedHash = ref<string | null>(null);

const sortedSnapshots = computed(() => {
  if (!casState.value) return [];
  const tracksByHash = new Map<string, string[]>();
  for (const t of casState.value.tracks) {
    const arr = tracksByHash.get(t.headTreeHash) ?? [];
    arr.push(t.name);
    tracksByHash.set(t.headTreeHash, arr);
  }
  const tagsByHash = new Map<string, string[]>();
  for (const t of casState.value.tags) {
    const arr = tagsByHash.get(t.treeHash) ?? [];
    arr.push(t.name);
    tagsByHash.set(t.treeHash, arr);
  }

  const enriched = casState.value.snapshots.map((s) => ({
    ...s,
    tracks: (tracksByHash.get(s.treeHash) ?? []).slice().sort(),
    tags: (tagsByHash.get(s.treeHash) ?? []).slice().sort(),
  }));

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
    const tags = casState.value!.tags
      .filter((t) => t.treeHash === s.treeHash)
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

function formatBytes(bytes: number): string {
  const gib = 1024 ** 3;
  const mib = 1024 ** 2;
  const kib = 1024;
  if (bytes >= gib) return `${(bytes / gib).toFixed(2)} GiB`;
  if (bytes >= mib) return `${(bytes / mib).toFixed(2)} MiB`;
  if (bytes >= kib) return `${(bytes / kib).toFixed(2)} KiB`;
  return `${bytes} B`;
}

async function refreshState() {
  loading.value = true;
  errorMessage.value = null;
  try {
    const data = await $fetch<CasGameResponse>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}`,
    );
    casState.value = data;
    if (data.snapshots.length > 0 && !newTrackHash.value) {
      newTrackHash.value = data.snapshots[0].treeHash;
    }
  } catch (err: unknown) {
    errorMessage.value = String(err);
  } finally {
    loading.value = false;
  }
}

function onFileSelected(ev: Event) {
  const input = ev.target as HTMLInputElement;
  selectedFile.value = input.files?.[0] ?? null;
}

async function startIngest() {
  errorMessage.value = null;
  if (ingestMode.value === "upload") {
    if (!selectedFile.value) return;
    startArchiveUpload({
      gameId: game.value.id,
      gameName: game.value.mName,
      file: selectedFile.value,
      getTrack: () => ingestTrack.value,
      getTags: () =>
        ingestTags.value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      onIngestStarted: (taskId) => {
        attachTask(taskId, "CAS ingest task");
      },
    });
    return;
  }

  busy.value = true;
  try {
    const tags = ingestTags.value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const { taskId } = await $fetch<{ taskId: string }>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/ingest`,
      {
        method: "POST",
        body: {
          sourcePath: sourcePath.value.trim(),
          track: ingestTrack.value.trim() || undefined,
          tags,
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

async function triggerVerify(deep: boolean) {
  busy.value = true;
  errorMessage.value = null;
  try {
    const { taskId } = await $fetch<{ taskId: string }>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/verify`,
      { method: "POST", body: { deep } },
    );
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
      `Delete snapshot "${snap.sourceName ?? snap.treeHash.slice(0, 12)}"?${refNote}\n\nRun "Clean Up Unused Data" afterwards to reclaim orphaned chunks.`,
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
    const tags = ingestTags.value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const { taskId } = await $fetch<{ taskId: string }>(
      `/api/v1/cas/admin/games/${encodeURIComponent(game.value.id)}/ingest`,
      {
        method: "POST",
        body: {
          uploadId,
          track: ingestTrack.value.trim() || undefined,
          tags,
        },
      },
    );
    attachTask(taskId, "Resumed CAS ingest task");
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
  void refreshState();
  try {
    const raw = sessionStorage.getItem(taskStorageKey());
    if (raw) {
      const saved = JSON.parse(raw) as { taskId?: string; label?: string };
      if (saved.taskId) {
        attachTask(saved.taskId, saved.label ?? "CAS task");
      }
    }
  } catch {
    // ignore invalid sessionStorage entry
  }
});
</script>
