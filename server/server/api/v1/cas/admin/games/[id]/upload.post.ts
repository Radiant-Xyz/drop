import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import sanitizeFilename from "sanitize-filename";
import aclManager from "~/server/internal/acls";
import { recordStagedUpload } from "~/server/internal/cas/db";
import {
  getAvailableDiskBytes,
  getStagingRootDir,
  validateGameId,
} from "~/server/internal/cas/store";

const MIN_STAGING_HEADROOM_BYTES = 512 * 1024 * 1024; // 512 MiB
const UUID_RE = /^[0-9a-f-]{36}$/i;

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

  try {
    if (chunkOffset > 0) {
      const existing = await fsp.stat(stagedPath).catch(() => null);
      if (!existing || existing.size !== chunkOffset) {
        throw createError({
          statusCode: 409,
          message: `Chunk offset mismatch: expected ${existing?.size ?? 0}, got ${chunkOffset}`,
        });
      }
    }

    await pipeline(
      h3.node.req,
      fs.createWriteStream(stagedPath, { flags: chunkOffset > 0 ? "a" : "w" }),
    );
    const stat = await fsp.stat(stagedPath);

    if (isFinal) {
      await recordStagedUpload({
        uploadId,
        gameId,
        filename,
        stagedPath,
        sizeBytes: stat.size,
      });
    }

    return {
      uploadId,
      filename,
      sizeBytes: stat.size,
      complete: isFinal,
    };
  } catch (err) {
    if (chunkOffset === 0) {
      await fsp.rm(uploadDir, { recursive: true, force: true }).catch(() => {});
    }
    throw err;
  }
});
