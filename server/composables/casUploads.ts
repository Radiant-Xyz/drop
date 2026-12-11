const UPLOAD_CHUNK_BYTES = 64 * 1024 * 1024; // 64 MiB per HTTP request
const RESUME_SAMPLE_BYTES = 1024 * 1024; // 1 MiB head/tail integrity sample

async function sha256Blob(blob: Blob): Promise<string | undefined> {
  if (!import.meta.client || !globalThis.crypto?.subtle) return undefined;
  const buf = await blob.arrayBuffer();
  const digest = await globalThis.crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export interface CasUploadJob {
  id: string;
  serverUploadId?: string;
  gameId: string;
  gameName: string;
  filename: string;
  totalSize: number;
  uploadedBytes: number;
  progress: number;
  status: "uploading" | "ingesting" | "error" | "cancelled";
  error?: string;
  taskId?: string;
}

const activeXhrs = new Map<string, XMLHttpRequest>();
const abortedJobs = new Set<string>();
let beforeUnloadAttached = false;

function syncBeforeUnload(jobs: CasUploadJob[]) {
  if (!import.meta.client) return;
  const hasUploading = jobs.some((j) => j.status === "uploading");
  if (hasUploading && !beforeUnloadAttached) {
    window.addEventListener("beforeunload", onBeforeUnload);
    beforeUnloadAttached = true;
  } else if (!hasUploading && beforeUnloadAttached) {
    window.removeEventListener("beforeunload", onBeforeUnload);
    beforeUnloadAttached = false;
  }
}

function onBeforeUnload(e: BeforeUnloadEvent) {
  e.preventDefault();
  e.returnValue = "";
}

class ChunkOffsetMismatchError extends Error {
  expectedOffset: number;
  constructor(expectedOffset: number, message: string) {
    super(message);
    this.expectedOffset = expectedOffset;
  }
}

export function useCasUploads() {
  const jobs = useState<CasUploadJob[]>("drop-cas-uploads", () => []);

  function uploadChunk(
    job: CasUploadJob,
    chunk: Blob,
    offset: number,
    isFinal: boolean,
    uploadId?: string,
    resumeHashes?: { head?: string; tail?: string },
  ): Promise<{ uploadId: string }> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      activeXhrs.set(job.id, xhr);
      xhr.open(
        "POST",
        `/api/v1/cas/admin/games/${encodeURIComponent(job.gameId)}/upload`,
      );
      xhr.setRequestHeader("x-file-name", encodeURIComponent(job.filename));
      xhr.setRequestHeader("x-chunk-offset", String(offset));
      xhr.setRequestHeader("x-total-size", String(job.totalSize));
      xhr.setRequestHeader("x-is-final", isFinal ? "1" : "0");
      if (uploadId) {
        xhr.setRequestHeader("x-upload-id", uploadId);
      }
      if (resumeHashes?.head) {
        xhr.setRequestHeader("x-resume-head-sha256", resumeHashes.head);
      }
      if (resumeHashes?.tail) {
        xhr.setRequestHeader("x-resume-tail-sha256", resumeHashes.tail);
      }
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable && job.totalSize > 0) {
          job.uploadedBytes = Math.min(job.totalSize, offset + e.loaded);
          job.progress = (job.uploadedBytes / job.totalSize) * 100;
        }
      };
      xhr.onload = () => {
        activeXhrs.delete(job.id);
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(JSON.parse(xhr.responseText));
        } else {
          if (xhr.status === 409) {
            try {
              const parsed = JSON.parse(xhr.responseText) as {
                data?: { expectedOffset?: number };
                message?: string;
              };
              if (
                typeof parsed?.data?.expectedOffset === "number" &&
                Number.isFinite(parsed.data.expectedOffset) &&
                parsed.data.expectedOffset >= 0
              ) {
                reject(
                  new ChunkOffsetMismatchError(
                    parsed.data.expectedOffset,
                    parsed.message ?? xhr.responseText,
                  ),
                );
                return;
              }
            } catch {
              // fall through to generic error
            }
          }
          reject(new Error(`Upload failed (${xhr.status}): ${xhr.responseText}`));
        }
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
    file: File;
    getTrack: () => string;
    getTags: () => string[];
    onIngestStarted?: (taskId: string) => void;
    resumeUploadId?: string;
    resumeOffset?: number;
  }): CasUploadJob {
    const initialOffset = Math.max(0, opts.resumeOffset ?? 0);
    const job: CasUploadJob = reactive({
      id: crypto.randomUUID(),
      serverUploadId: opts.resumeUploadId,
      gameId: opts.gameId,
      gameName: opts.gameName,
      filename: opts.file.name,
      totalSize: opts.file.size,
      uploadedBytes: initialOffset,
      progress:
        opts.file.size > 0
          ? Math.min(100, (initialOffset / opts.file.size) * 100)
          : 0,
      status: "uploading",
    });

    jobs.value.push(job);
    syncBeforeUnload(jobs.value);

    void (async () => {
      try {
        let offset = initialOffset;
        let uploadId: string | undefined = opts.resumeUploadId;
        let verifyResumeHashes = Boolean(uploadId && offset > 0);
        let offsetSyncRetries = 0;

        if (offset > job.totalSize) {
          throw new Error(
            "Selected file is smaller than the partial upload on disk.",
          );
        }

        let prefetched: { offset: number; end: number; promise: Promise<ArrayBuffer> } | null =
          null;

        while (true) {
          if (abortedJobs.has(job.id)) {
            throw new Error("Upload cancelled");
          }
          const end: number = Math.min(job.totalSize, offset + UPLOAD_CHUNK_BYTES);
          const isFinal = end >= job.totalSize;

          let chunk: Blob;
          if (
            prefetched &&
            prefetched.offset === offset &&
            prefetched.end === end
          ) {
            const buf = await prefetched.promise;
            chunk = new Blob([buf]);
            prefetched = null;
          } else {
            prefetched = null;
            chunk = opts.file.slice(offset, end);
          }

          // Double-buffer: kick off reading the next 64 MiB chunk from disk/NAS
          // while the current chunk is streaming over HTTP and flushing to Postgres.
          if (!isFinal) {
            const nextOffset: number = end;
            const nextEnd: number = Math.min(
              job.totalSize,
              nextOffset + UPLOAD_CHUNK_BYTES,
            );
            prefetched = {
              offset: nextOffset,
              end: nextEnd,
              promise: opts.file.slice(nextOffset, nextEnd).arrayBuffer(),
            };
          }

          let resumeHashes: { head?: string; tail?: string } | undefined;
          if (verifyResumeHashes) {
            const sampleLen = Math.min(RESUME_SAMPLE_BYTES, offset);
            const [head, tail] = await Promise.all([
              sha256Blob(opts.file.slice(0, sampleLen)),
              sha256Blob(opts.file.slice(offset - sampleLen, offset)),
            ]);
            resumeHashes = { head, tail };
            verifyResumeHashes = false;
          }

          let res: { uploadId: string };
          try {
            res = await uploadChunk(
              job,
              chunk,
              offset,
              isFinal,
              uploadId,
              resumeHashes,
            );
          } catch (err) {
            if (
              err instanceof ChunkOffsetMismatchError &&
              offsetSyncRetries < 2 &&
              err.expectedOffset <= job.totalSize
            ) {
              offsetSyncRetries += 1;
              offset = err.expectedOffset;
              prefetched = null;
              job.uploadedBytes = offset;
              job.progress =
                job.totalSize > 0 ? (offset / job.totalSize) * 100 : 0;
              verifyResumeHashes = Boolean(uploadId && offset > 0);
              continue;
            }
            throw err;
          }
          uploadId = res.uploadId;
          job.serverUploadId = uploadId;
          offset = end;
          job.uploadedBytes = offset;
          job.progress = job.totalSize > 0 ? (offset / job.totalSize) * 100 : 100;
          if (isFinal) break;
        }

        const track = opts.getTrack().trim() || undefined;
        const tags = opts.getTags();
        const { taskId } = await $fetch<{ taskId: string }>(
          `/api/v1/cas/admin/games/${encodeURIComponent(job.gameId)}/ingest`,
          {
            method: "POST",
            body: { uploadId, track, tags },
          },
        );
        job.taskId = taskId;
        job.status = "ingesting";
        if (import.meta.client) {
          try {
            sessionStorage.setItem(
              `drop_cas_active_task_${job.gameId}`,
              JSON.stringify({ taskId, label: "CAS ingest task" }),
            );
          } catch {
            // ignore
          }
        }
        opts.onIngestStarted?.(taskId);
      } catch (err: unknown) {
        if (abortedJobs.has(job.id)) {
          job.status = "cancelled";
        } else {
          job.status = "error";
          job.error = String(err);
        }
      } finally {
        abortedJobs.delete(job.id);
        syncBeforeUnload(jobs.value);
      }
    })();

    return job;
  }

  function cancelUpload(jobId: string) {
    abortedJobs.add(jobId);
    activeXhrs.get(jobId)?.abort();
    const job = jobs.value.find((j) => j.id === jobId);
    if (job) {
      if (job.status === "uploading") {
        job.status = "cancelled";
      }
      if (job.serverUploadId) {
        const sid = job.serverUploadId;
        const gid = job.gameId;
        void $fetch(
          `/api/v1/cas/admin/games/${encodeURIComponent(gid)}/uploads/${encodeURIComponent(sid)}`,
          { method: "DELETE" },
        ).catch(() => {});
      }
    }
    syncBeforeUnload(jobs.value);
  }

  function dismissUpload(jobId: string) {
    const idx = jobs.value.findIndex((j) => j.id === jobId);
    if (idx !== -1) {
      jobs.value.splice(idx, 1);
    }
    syncBeforeUnload(jobs.value);
  }

  return {
    jobs,
    startArchiveUpload,
    cancelUpload,
    dismissUpload,
  };
}
