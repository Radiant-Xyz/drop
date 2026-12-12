import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";
import sanitizeFilename from "sanitize-filename";
import aclManager from "~/server/internal/acls";
import prisma from "~/server/internal/db/database";
import { recordStagedUpload, casTrackExists } from "~/server/internal/cas/db";
import {
  getAvailableDiskBytes,
  getStagingRootDir,
  validateGameId,
  validateRefName,
} from "~/server/internal/cas/store";
import { orderArchiveFiles, type ArchiveFile } from "~/utils/archive-parts";

export default defineEventHandler(async (event) => {
  if (!(await aclManager.allowSystemACL(event, ["game:update"])))
    throw createError({ statusCode: 403 });
  const gameId = validateGameId(getRouterParam(event, "id") ?? "");
  if (
    !(await prisma.game.findUnique({
      where: { id: gameId },
      select: { id: true },
    }))
  )
    throw createError({ statusCode: 404, message: "Game not found" });
  const body: unknown = await readBody(event);
  let files: ArchiveFile[];
  let options:
    | { track?: string; tags: string[]; advanceTrackHead: boolean }
    | undefined;
  try {
    if (
      !body ||
      typeof body !== "object" ||
      !("files" in body) ||
      !Array.isArray(body.files)
    )
      throw new Error("An archive file manifest is required.");
    if ("options" in body) {
      const value = body.options;
      if (
        !value ||
        typeof value !== "object" ||
        !("tags" in value) ||
        !Array.isArray(value.tags) ||
        value.tags.length > 1000 ||
        value.tags.some((tag) => typeof tag !== "string") ||
        ("track" in value &&
          value.track !== undefined &&
          typeof value.track !== "string")
      )
        throw new Error("Invalid archive ingest options.");
      if (
        "advanceTrackHead" in value &&
        typeof value.advanceTrackHead !== "boolean"
      )
        throw new Error("Invalid track promotion option.");
      options = {
        advanceTrackHead:
          "advanceTrackHead" in value && value.advanceTrackHead === true,
        track:
          "track" in value &&
          typeof value.track === "string" &&
          value.track.trim()
            ? validateRefName(value.track.trim())
            : undefined,
        tags: value.tags.map((tag) => validateRefName(tag.trim())),
      };
    }
    files = orderArchiveFiles(
      body.files.map((file: unknown) => {
        if (
          !file ||
          typeof file !== "object" ||
          !("filename" in file) ||
          typeof file.filename !== "string" ||
          !("totalSize" in file) ||
          typeof file.totalSize !== "number" ||
          sanitizeFilename(file.filename) !== file.filename
        )
          throw new Error("Invalid archive file manifest.");
        return { filename: file.filename, totalSize: file.totalSize };
      }),
    );
  } catch (error) {
    throw createError({
      statusCode: 400,
      message: String(error instanceof Error ? error.message : error),
    });
  }
  if (
    options?.track &&
    !options.advanceTrackHead &&
    !(await casTrackExists(gameId, options.track))
  )
    throw createError({
      statusCode: 400,
      message:
        "This track does not exist. Create it first, or explicitly select this snapshot as its active version.",
    });
  if (options?.advanceTrackHead && !options.track)
    throw createError({
      statusCode: 400,
      message: "Choose a track before requesting promotion.",
    });
  const staging = getStagingRootDir();
  if (
    (await getAvailableDiskBytes(staging)) <
    files.reduce((total, file) => total + file.totalSize, 0) + 512 * 1024 * 1024
  )
    throw createError({
      statusCode: 507,
      message: "Insufficient disk space for the complete archive set.",
    });
  const uploadId = crypto.randomUUID();
  const directory = path.join(staging, uploadId);
  await fsp.mkdir(directory, { recursive: true });
  try {
    await recordStagedUpload({
      uploadId,
      gameId,
      filename: files[0]!.filename,
      stagedPath: path.join(directory, files[0]!.filename),
      sizeBytes: 0,
      options,
      status: "uploading",
      parts: files.map((file) => ({
        ...file,
        uploadedBytes: 0,
        complete: false,
      })),
    });
  } catch (error) {
    await fsp.rmdir(directory);
    throw error;
  }
  return { uploadId, files };
});
