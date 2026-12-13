import {
  orderArchiveFiles,
  type ArchiveUploadPart,
} from "~/utils/archive-parts";
import { UploadQueue } from "~/utils/upload-queue";
import { casUploadErrorMessage } from "~/utils/cas-upload-error";
import type { TaskSyncState } from "~/utils/task-subscriptions";

const CHUNK_BYTES = 64 * 1024 * 1024;
const SAMPLE_BYTES = 1024 * 1024;
export interface CasUploadJob {
  id: string;
  serverUploadId?: string;
  gameId: string;
  gameName: string;
  filename: string;
  advanceTrackHead: boolean;
  track?: string;
  tags: string[];
  parts: ArchiveUploadPart[];
  totalSize: number;
  uploadedBytes: number;
  progress: number;
  status:
    | "queued"
    | "uploading"
    | "ingesting"
    | "completed"
    | "error"
    | "cancelled";
  error?: string;
  taskId?: string;
  taskState?: TaskSyncState;
  ingestProgress?: number;
}
const uploadQueue = new UploadQueue();
const preparations = new Map<string, Promise<void>>();
const activeXhrs = new Map<string, XMLHttpRequest>();
const abortedJobs = new Set<string>();
const monitors = new Map<string, () => void>();
let beforeUnloadAttached = false;
function onBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = "";
}
function syncBeforeUnload(jobs: CasUploadJob[]) {
  if (!import.meta.client) return;
  const uploading = jobs.some(
    (job) => job.status === "uploading" || job.status === "queued",
  );
  if (uploading === beforeUnloadAttached) return;
  beforeUnloadAttached = uploading;
  if (uploading) window.addEventListener("beforeunload", onBeforeUnload);
  else window.removeEventListener("beforeunload", onBeforeUnload);
}
class OffsetMismatch extends Error {
  constructor(
    public expectedOffset: number,
    message: string,
  ) {
    super(message);
  }
}
async function sha256(blob: Blob) {
  if (!globalThis.crypto?.subtle)
    throw new Error("Resuming uploads requires a secure browser connection.");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    await blob.arrayBuffer(),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
function watchIngest(job: CasUploadJob): Promise<void> {
  return new Promise((resolve) => {
    const monitor = useTaskMonitor(job.taskId!);
    const stop = () => {
      stopWatch();
      monitor.stop();
      monitors.delete(job.id);
      resolve();
    };
    function update() {
      job.taskState = monitor.state.value;
      const task = monitor.task.value;
      if (monitor.state.value === "unavailable") {
        job.status = "error";
        job.error =
          monitor.message.value ??
          "Ingestion task is no longer available. Resume the staged archive to retry.";
        stop();
        return;
      }
      if (!task) return;
      job.ingestProgress = task.progress;
      if (task.success) job.status = "completed";
      else if (task.error) {
        job.status = "error";
        job.error = `${task.error.title}: ${task.error.description}`;
      } else return;
      stop();
    }
    const stopWatch = watch([monitor.task, monitor.state], update);
    monitors.set(job.id, stop);
    update();
  });
}
export function useCasUploads() {
  const jobs = useState<CasUploadJob[]>("drop-cas-uploads", () => []);
  const notificationCount = computed(() => jobs.value.length);
  function uploadChunk(
    job: CasUploadJob,
    part: ArchiveUploadPart,
    chunk: Blob,
    offset: number,
    previousBytes: number,
    final: boolean,
    hashes?: { head: string; tail: string },
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXhrs.set(job.id, xhr);
      xhr.open(
        "POST",
        `/api/v1/cas/admin/games/${encodeURIComponent(job.gameId)}/upload`,
      );
      xhr.setRequestHeader("x-upload-id", job.serverUploadId!);
      xhr.setRequestHeader("x-file-name", encodeURIComponent(part.filename));
      xhr.setRequestHeader("x-total-size", String(part.totalSize));
      xhr.setRequestHeader("x-chunk-offset", String(offset));
      xhr.setRequestHeader("x-is-final", final ? "1" : "0");
      if (hashes) {
        xhr.setRequestHeader("x-resume-head-sha256", hashes.head);
        xhr.setRequestHeader("x-resume-tail-sha256", hashes.tail);
      }
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) {
          job.uploadedBytes = Math.min(
            job.totalSize,
            previousBytes + offset + event.loaded,
          );
          job.progress = (job.uploadedBytes / job.totalSize) * 100;
        }
      };
      xhr.onload = () => {
        activeXhrs.delete(job.id);
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve();
          return;
        }
        if (xhr.status === 409) {
          try {
            const body = JSON.parse(xhr.responseText);
            if (
              Number.isSafeInteger(body?.data?.expectedOffset) &&
              body.data.expectedOffset >= 0
            ) {
              reject(
                new OffsetMismatch(
                  body.data.expectedOffset,
                  body.message ?? xhr.responseText,
                ),
              );
              return;
            }
          } catch {
            /* report the HTTP error below */
          }
        }
        reject(new Error(`Upload failed (${xhr.status}): ${xhr.responseText}`));
      };
      xhr.onerror = () => {
        activeXhrs.delete(job.id);
        reject(new Error("Network error during upload"));
      };
      xhr.onabort = () => {
        activeXhrs.delete(job.id);
        reject(new Error("Upload cancelled"));
      };
      xhr.send(chunk);
    });
  }
  function startArchiveUpload(opts: {
    gameId: string;
    gameName: string;
    password?: string;
    advanceTrackHead?: boolean;
    file?: File;
    files?: File[];
    getTrack: () => string;
    getTags: () => string[];
    onIngestStarted?: (taskId: string) => void;
    resumeUploadId?: string;
    resumeOffset?: number;
    resumeParts?: ArchiveUploadPart[];
  }): CasUploadJob {
    const files = orderArchiveFiles(
      (opts.files ?? (opts.file ? [opts.file] : [])).map((file) => ({
        filename: file.name,
        totalSize: file.size,
        file,
      })),
    );
    const parts = files.map((file, index) => ({
      filename: file.filename,
      totalSize: file.totalSize,
      uploadedBytes:
        opts.resumeParts?.find((part) => part.filename === file.filename)
          ?.uploadedBytes ?? (index === 0 ? (opts.resumeOffset ?? 0) : 0),
      complete:
        opts.resumeParts?.find((part) => part.filename === file.filename)
          ?.complete ?? false,
    }));
    const totalSize = parts.reduce((sum, part) => sum + part.totalSize, 0);
    const initial = parts.reduce((sum, part) => sum + part.uploadedBytes, 0);
    const track = opts.getTrack().trim() || undefined;
    const tags = [...opts.getTags()];
    const advanceTrackHead = Boolean(track && opts.advanceTrackHead);
    const job = reactive<CasUploadJob>({
      id: crypto.randomUUID(),
      serverUploadId: opts.resumeUploadId,
      gameId: opts.gameId,
      gameName: opts.gameName,
      filename: parts[0]!.filename,
      parts,
      totalSize,
      uploadedBytes: initial,
      progress: (initial / totalSize) * 100,
      status: "queued",
      track,
      tags,
      advanceTrackHead,
    });
    jobs.value.push(job);
    syncBeforeUnload(jobs.value);
    const checkCancelled = () => {
      if (abortedJobs.has(job.id)) throw new Error("Upload cancelled");
    };
    const preparation = (async () => {
      if (!job.serverUploadId) {
        const result = await $fetch<{ uploadId: string }>(
          `/api/v1/cas/admin/games/${encodeURIComponent(job.gameId)}/uploads`,
          {
            method: "POST",
            body: {
              options: { track, tags, advanceTrackHead },
              files: parts.map(({ filename, totalSize }) => ({
                filename,
                totalSize,
              })),
            },
          },
        );
        job.serverUploadId = result.uploadId;
      }
    })();
    preparations.set(job.id, preparation);
    void preparation.catch((error) => {
      if (uploadQueue.cancel(job.id)) {
        job.status = "error";
        job.error = casUploadErrorMessage(error);
        preparations.delete(job.id);
        syncBeforeUnload(jobs.value);
      }
    });
    void uploadQueue
      .enqueue(job.id, async () => {
        try {
          await preparation;
          checkCancelled();
          job.status = "uploading";
          let previousBytes = 0;
          for (let index = 0; index < files.length; index++) {
            const file = files[index]!.file;
            const part = job.parts[index]!;
            if (part.uploadedBytes > file.size)
              throw new Error(
                `Selected file is smaller than the staged archive part: ${file.name}`,
              );
            let offset = part.uploadedBytes;
            let verify = offset > 0;
            let retries = 0;
            let prefetched:
              | { offset: number; end: number; promise: Promise<ArrayBuffer> }
              | undefined;
            while (true) {
              checkCancelled();
              const end = Math.min(part.totalSize, offset + CHUNK_BYTES);
              const final = end === part.totalSize;
              const chunk =
                prefetched?.offset === offset && prefetched.end === end
                  ? new Blob([await prefetched.promise])
                  : file.slice(offset, end);
              prefetched = undefined;
              if (!final) {
                const nextEnd = Math.min(part.totalSize, end + CHUNK_BYTES);
                const promise = file.slice(end, nextEnd).arrayBuffer();
                void promise.catch(() => {});
                prefetched = { offset: end, end: nextEnd, promise };
              }
              let hashes: { head: string; tail: string } | undefined;
              if (verify) {
                const length = Math.min(SAMPLE_BYTES, offset);
                const [head, tail] = await Promise.all([
                  sha256(file.slice(0, length)),
                  sha256(file.slice(offset - length, offset)),
                ]);
                hashes = { head, tail };
                verify = false;
              }
              checkCancelled();
              try {
                await uploadChunk(
                  job,
                  part,
                  chunk,
                  offset,
                  previousBytes,
                  final,
                  hashes,
                );
              } catch (error) {
                if (
                  error instanceof OffsetMismatch &&
                  retries < 2 &&
                  error.expectedOffset <= part.totalSize
                ) {
                  retries++;
                  offset = error.expectedOffset;
                  part.uploadedBytes = offset;
                  job.uploadedBytes = previousBytes + offset;
                  job.progress = (job.uploadedBytes / totalSize) * 100;
                  prefetched = undefined;
                  verify = offset > 0;
                  continue;
                }
                throw error;
              }
              offset = end;
              part.uploadedBytes = end;
              part.complete = final;
              job.uploadedBytes = previousBytes + end;
              job.progress = (job.uploadedBytes / totalSize) * 100;
              if (final) break;
            }
            previousBytes += part.totalSize;
          }
          checkCancelled();
          job.status = "ingesting";
          syncBeforeUnload(jobs.value);
          const { taskId } = await $fetch<{ taskId: string }>(
            `/api/v1/cas/admin/games/${encodeURIComponent(job.gameId)}/ingest`,
            {
              method: "POST",
              body: {
                uploadId: job.serverUploadId,
                track: track ?? "",
                tags,
                advanceTrackHead,
                password: opts.password,
              },
            },
          );
          job.taskId = taskId;
          try {
            sessionStorage.setItem(
              `drop_cas_active_task_${job.gameId}`,
              JSON.stringify({ taskId, label: "CAS ingest task" }),
            );
          } catch {
            /* storage can be unavailable */
          }
          const completion = watchIngest(job);
          opts.onIngestStarted?.(taskId);
          await completion;
        } catch (error) {
          if (abortedJobs.has(job.id)) {
            job.status = "cancelled";
            if (job.serverUploadId) {
              try {
                await $fetch(
                  `/api/v1/cas/admin/games/${encodeURIComponent(job.gameId)}/uploads/${encodeURIComponent(job.serverUploadId)}`,
                  { method: "DELETE" },
                );
              } catch (cleanupError) {
                job.error = casUploadErrorMessage(cleanupError);
              }
            }
          } else {
            job.status = "error";
            job.error = casUploadErrorMessage(error);
          }
        } finally {
          abortedJobs.delete(job.id);
          preparations.delete(job.id);
          syncBeforeUnload(jobs.value);
        }
      })
      .catch((error) => {
        job.status = "error";
        job.error = casUploadErrorMessage(error);
        syncBeforeUnload(jobs.value);
      });
    return job;
  }
  function cancelUpload(id: string) {
    const job = jobs.value.find((job) => job.id === id);
    if (!job || (job.status !== "uploading" && job.status !== "queued")) return;
    abortedJobs.add(id);
    if (uploadQueue.cancel(id)) {
      job.status = "cancelled";
      void (async () => {
        try {
          await preparations.get(id);
          if (job.serverUploadId)
            await $fetch(
              `/api/v1/cas/admin/games/${encodeURIComponent(job.gameId)}/uploads/${encodeURIComponent(job.serverUploadId)}`,
              { method: "DELETE" },
            );
        } catch (error) {
          job.error = casUploadErrorMessage(error);
        } finally {
          preparations.delete(id);
          abortedJobs.delete(id);
          syncBeforeUnload(jobs.value);
        }
      })();
    } else activeXhrs.get(id)?.abort();
  }
  function dismissUpload(id: string) {
    const index = jobs.value.findIndex((job) => job.id === id);
    if (
      index < 0 ||
      ["queued", "uploading", "ingesting"].includes(jobs.value[index]!.status)
    )
      return;
    monitors.get(id)?.();
    jobs.value.splice(index, 1);
  }
  return {
    jobs,
    notificationCount,
    startArchiveUpload,
    waitForUploadRegistration: (id: string) =>
      preparations.get(id) ?? Promise.resolve(),
    cancelUpload,
    dismissUpload,
  };
}
