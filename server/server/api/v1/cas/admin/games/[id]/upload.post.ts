import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import sanitizeFilename from "sanitize-filename";
import aclManager from "~/server/internal/acls";
import {
  deleteStagedUploadRow,
  recordStagedUpload,
} from "~/server/internal/cas/db";
import {
  getAvailableDiskBytes,
  getStagingRootDir,
  validateGameId,
} from "~/server/internal/cas/store";

const MIN_STAGING_HEADROOM_BYTES = 512 * 1024 * 1024; // 512 MiB
const RESUME_SAMPLE_BYTES = 1024 * 1024; // 1 MiB head/tail integrity sample
const UUID_RE = /^[0-9a-f-]{36}$/i;

async function sha256Slice(
  filePath: string,
  start: number,
  length: number,
): Promise<string> {
  const fh = await fsp.open(filePath, "r");
  try {
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, start);
    return crypto
      .createHash("sha256")
      .update(buf.subarray(0, bytesRead))
      .digest("hex");
  } finally {
    await fh.close();
  }
}

/**
 * Stream a game archive (either in a single request or in resumable chunks via
 * `x-upload-id` / `x-chunk-offset` / `x-is-final`) directly to
 * `<DROP_CAS_DIR>/_staging/<uploadId>/` without buffering in RAM and without
 * disabling Node's global `http.Server.requestTimeout`.
 */
export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");

  const rawName = getHeader(h3, "x-file-name") ?? "snapshot.zip";
  const filename = sanitizeFilename(decodeURIComponent(rawName)) || "snapshot.zip";
  const incomingUploadId = getHeader(h3, "x-upload-id")?.trim();
  const chunkOffset = Number(getHeader(h3, "x-chunk-offset") ?? "0");
  const totalSize = Number(
    getHeader(h3, "x-total-size") ?? getHeader(h3, "content-length") ?? "0",
  );
  const isFinal = getHeader(h3, "x-is-final") !== "0";

  if (!Number.isFinite(chunkOffset) || chunkOffset < 0) {
    throw createError({ statusCode: 400, message: "Invalid x-chunk-offset" });
  }

  const stagingRoot = getStagingRootDir();
  if (chunkOffset === 0) {
    const avail = await getAvailableDiskBytes(stagingRoot);
    const required =
      (Number.isFinite(totalSize) && totalSize > 0 ? totalSize : 0) +
      MIN_STAGING_HEADROOM_BYTES;
    if (avail < required) {
      throw createError({
        statusCode: 507,
        message: `Insufficient staging disk space: ${(avail / 1024 ** 3).toFixed(2)} GiB available, need at least ${(required / 1024 ** 3).toFixed(2)} GiB.`,
      });
    }
  }

  let uploadId: string;
  if (incomingUploadId) {
    if (!UUID_RE.test(incomingUploadId)) {
      throw createError({ statusCode: 400, message: "Invalid x-upload-id" });
    }
    uploadId = incomingUploadId;
  } else {
    uploadId = crypto.randomUUID();
  }

  const uploadDir = path.join(stagingRoot, uploadId);
  await fsp.mkdir(uploadDir, { recursive: true });
  const stagedPath = path.join(uploadDir, filename);

  let pipelineStarted = false;

  try {
    if (chunkOffset > 0) {
      const existing = await fsp.stat(stagedPath).catch(() => null);
      if (!existing || existing.size !== chunkOffset) {
        throw createError({
          statusCode: 409,
          message: `Chunk offset mismatch: expected ${existing?.size ?? 0}, got ${chunkOffset}`,
          data: { expectedOffset: existing?.size ?? 0 },
        });
      }

      const expectedHead = getHeader(h3, "x-resume-head-sha256")?.trim().toLowerCase();
      const expectedTail = getHeader(h3, "x-resume-tail-sha256")?.trim().toLowerCase();
      if (expectedHead || expectedTail) {
        const sampleLen = Math.min(RESUME_SAMPLE_BYTES, existing.size);
        if (expectedHead) {
          const actualHead = await sha256Slice(stagedPath, 0, sampleLen);
          if (actualHead !== expectedHead) {
            throw createError({
              statusCode: 409,
              message:
                "Selected file does not match the partial upload on disk (header mismatch).",
            });
          }
        }
        if (expectedTail) {
          const actualTail = await sha256Slice(
            stagedPath,
            existing.size - sampleLen,
            sampleLen,
          );
          if (actualTail !== expectedTail) {
            throw createError({
              statusCode: 409,
              message:
                "Selected file does not match the partial upload on disk (tail mismatch).",
            });
          }
        }
      }
    }

    pipelineStarted = true;
    await pipeline(
      h3.node.req,
      fs.createWriteStream(stagedPath, {
        flags: chunkOffset > 0 ? "a" : "w",
        highWaterMark: 4 * 1024 * 1024,
      }),
    );
    const stat = await fsp.stat(stagedPath);

    await recordStagedUpload({
      uploadId,
      gameId,
      filename,
      stagedPath,
      sizeBytes: stat.size,
      status: isFinal ? "ready" : "uploading",
    });

    return {
      uploadId,
      filename,
      sizeBytes: stat.size,
      complete: isFinal,
    };
  } catch (err) {
    if (chunkOffset === 0) {
      await fsp.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
      await deleteStagedUploadRow(uploadId).catch(() => {});
    } else if (pipelineStarted) {
      // Roll back any partially written trailing bytes from an interrupted chunk
      // so disk size and DB size stay in sync for subsequent resume attempts.
      await fsp.truncate(stagedPath, chunkOffset).catch(() => {});
    }
    throw err;
  }
});
