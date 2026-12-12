import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import sanitizeFilename from "sanitize-filename";
import aclManager from "~/server/internal/acls";
import {
  deleteStagedUploadRow,
  getStagedUpload,
  recordStagedUpload,
} from "~/server/internal/cas/db";
import {
  getAvailableDiskBytes,
  getStagingRootDir,
  validateGameId,
} from "~/server/internal/cas/store";
import { withUploadLock } from "~/utils/upload-lock";

const MAX_CHUNK_BYTES = 64 * 1024 * 1024;
const SAMPLE_BYTES = 1024 * 1024;
async function sha256Slice(filePath: string, start: number, length: number) {
  const file = await fsp.open(filePath, "r");
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    return crypto
      .createHash("sha256")
      .update(buffer.subarray(0, bytesRead))
      .digest("hex");
  } finally {
    await file.close();
  }
}

export default defineEventHandler(async (event) => {
  if (!(await aclManager.allowSystemACL(event, ["game:update"])))
    throw createError({ statusCode: 403 });
  const gameId = validateGameId(getRouterParam(event, "id") ?? "");
  let filename: string;
  try {
    filename =
      sanitizeFilename(
        decodeURIComponent(getHeader(event, "x-file-name") ?? "snapshot.zip"),
      ) || "snapshot.zip";
  } catch {
    throw createError({
      statusCode: 400,
      message: "Invalid archive filename encoding",
    });
  }
  const incomingId = getHeader(event, "x-upload-id")?.trim();
  const offset = Number(getHeader(event, "x-chunk-offset") ?? "0");
  const totalSize = Number(
    getHeader(event, "x-total-size") ??
      getHeader(event, "content-length") ??
      "0",
  );
  const final = getHeader(event, "x-is-final") !== "0";
  if (
    (incomingId &&
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(incomingId)) ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(totalSize) ||
    totalSize <= 0 ||
    offset > totalSize
  )
    throw createError({
      statusCode: 400,
      message: "Invalid upload ID, size, or chunk offset",
    });
  const uploadId = incomingId ?? crypto.randomUUID();
  return withUploadLock(uploadId, async () => {
    const staged = incomingId ? await getStagedUpload(uploadId, gameId) : null;
    if (incomingId && !staged)
      throw createError({
        statusCode: 404,
        message: "Staged upload not found for this game",
      });
    if (staged?.status === "ingesting")
      throw createError({
        statusCode: 409,
        message: "Archive is already being ingested",
      });
    const parts = staged?.parts?.map((part) => ({ ...part }));
    const part = parts?.find((file) => file.filename === filename);
    if (parts && (!part || part.totalSize !== totalSize))
      throw createError({
        statusCode: 409,
        message: "File does not match the archive manifest",
      });
    if (!parts && staged && staged.filename !== filename)
      throw createError({
        statusCode: 409,
        message: "File does not match the staged archive",
      });
    const directory = path.join(getStagingRootDir(), uploadId);
    await fsp.mkdir(directory, { recursive: true });
    const stagedPath = path.join(directory, filename);
    const size = (await fsp.stat(stagedPath).catch(() => null))?.size ?? 0;
    // Never truncate an existing part when a stale client retries chunk zero.
    if (size !== offset)
      throw createError({
        statusCode: 409,
        message: `Chunk offset mismatch: expected ${size}, got ${offset}`,
        data: { expectedOffset: size },
      });
    if (part?.complete) {
      if (offset !== totalSize || !final)
        throw createError({
          statusCode: 409,
          message: "Archive part is already complete",
        });
    }
    if (offset === 0) {
      const remaining = parts
        ? parts.reduce(
            (sum, file) => sum + file.totalSize - file.uploadedBytes,
            0,
          )
        : totalSize;
      if (
        (await getAvailableDiskBytes(directory)) <
        remaining + 512 * 1024 * 1024
      )
        throw createError({
          statusCode: 507,
          message: "Insufficient staging disk space",
        });
    }
    for (const [header, start] of [
      ["x-resume-head-sha256", 0],
      [
        "x-resume-tail-sha256",
        Math.max(0, offset - Math.min(SAMPLE_BYTES, offset)),
      ],
    ] as const) {
      const expected = getHeader(event, header)?.toLowerCase();
      if (
        expected &&
        (!/^[0-9a-f]{64}$/.test(expected) ||
          expected !==
            (await sha256Slice(
              stagedPath,
              start,
              Math.min(SAMPLE_BYTES, offset),
            )))
      )
        throw createError({
          statusCode: 409,
          message: "Selected file does not match the partial upload on disk",
        });
    }
    let received = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > MAX_CHUNK_BYTES || offset + received > totalSize)
          callback(
            createError({
              statusCode: 413,
              message: "Upload chunk exceeds its declared size or 64 MiB limit",
            }),
          );
        else callback(null, chunk);
      },
    });
    try {
      await pipeline(
        event.node.req,
        limit,
        fs.createWriteStream(stagedPath, {
          flags: "a",
          highWaterMark: 4 * 1024 * 1024,
        }),
      );
      const end = offset + received;
      if (final && end !== totalSize)
        throw createError({
          statusCode: 400,
          message: "Final chunk does not complete the archive part",
        });
      if (part) {
        part.uploadedBytes = end;
        part.complete = final;
      }
      await recordStagedUpload({
        uploadId,
        gameId,
        filename: staged?.filename ?? filename,
        stagedPath: staged?.staged_path ?? stagedPath,
        sizeBytes: parts
          ? parts.reduce((sum, file) => sum + file.uploadedBytes, 0)
          : end,
        status: parts
          ? parts.every((file) => file.complete)
            ? "ready"
            : "uploading"
          : final
            ? "ready"
            : "uploading",
        parts,
      });
      return { uploadId, filename, sizeBytes: end, complete: final };
    } catch (error) {
      if (!incomingId) {
        await fsp.rm(directory, { recursive: true, force: true });
        await deleteStagedUploadRow(uploadId);
      } else await fsp.truncate(stagedPath, offset).catch(() => {});
      throw error;
    }
  });
});
