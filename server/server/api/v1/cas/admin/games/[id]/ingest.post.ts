import {
  casMaintenanceReporter,
  ingestProgressStages,
} from "~/utils/cas-maintenance-progress";
import crypto from "node:crypto";
import { withUploadLock } from "~/utils/upload-lock";
import {
  orderArchiveFiles,
  archiveSupportsPassword,
} from "~/utils/archive-parts";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import aclManager from "~/server/internal/acls";
import {
  deleteStagedUploadRow,
  getStagedUpload,
  setStagedUploadStatus,
  saveStagedIngestOptions,
  casTrackExists,
} from "~/server/internal/cas/db";
import { broadcastClientEvent } from "~/server/internal/clients/events";
import {
  refreshGameCasStats,
  resolveGameCasLocation,
  runDownpourCas,
  syncGameRefsToDb,
  withCasStoreMutation,
  validateGameId,
  validateRefName,
} from "~/server/internal/cas/store";
import prisma from "~/server/internal/db/database";
import taskHandler from "~/server/internal/tasks";

interface IngestBody {
  advanceTrackHead?: boolean;
  password?: string;
  sourcePath?: string;
  uploadId?: string;
  track?: string;
  tags?: string[];
  skipSpaceCheck?: boolean;
}

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: { id: true, mName: true },
  });
  if (!game) {
    throw createError({ statusCode: 404, message: "Game not found" });
  }

  const body = (await readBody<IngestBody>(h3)) ?? {};
  if (
    (body.advanceTrackHead !== undefined &&
      typeof body.advanceTrackHead !== "boolean") ||
    (body.password !== undefined &&
      (typeof body.password !== "string" ||
        Buffer.byteLength(body.password, "utf8") > 4096)) ||
    (body.uploadId !== undefined &&
      (typeof body.uploadId !== "string" ||
        !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(
          body.uploadId,
        ))) ||
    (body.sourcePath !== undefined && typeof body.sourcePath !== "string") ||
    (body.track !== undefined && typeof body.track !== "string") ||
    (body.tags !== undefined &&
      (!Array.isArray(body.tags) ||
        body.tags.some((tag) => typeof tag !== "string"))) ||
    (body.skipSpaceCheck !== undefined &&
      typeof body.skipSpaceCheck !== "boolean")
  )
    throw createError({ statusCode: 400, message: "Invalid ingest request" });
  let track = body.track?.trim()
    ? validateRefName(body.track.trim())
    : undefined;
  let tags = (body.tags ?? [])
    .map((t) => t.trim())
    .filter(Boolean)
    .map(validateRefName);

  let advanceTrackHead = body.advanceTrackHead === true;
  const uploadLockId = body.uploadId || crypto.randomUUID();
  return withUploadLock(uploadLockId, async () => {
    let volumes: string[] = [];
    let sourcePath: string;
    let cleanupUploadDir: string | null = null;
    let cleanupUploadId: string | null = null;

    if (body.uploadId) {
      const staged = await getStagedUpload(body.uploadId, gameId);
      if (!staged) {
        throw createError({
          statusCode: 404,
          message: "Staged upload not found or already cleaned up",
        });
      }
      if (body.advanceTrackHead === undefined)
        advanceTrackHead = staged.options?.advanceTrackHead === true;
      if (body.track === undefined && staged.options?.track)
        track = validateRefName(staged.options.track);
      if (body.tags === undefined && staged.options?.tags)
        tags = staged.options.tags.map(validateRefName);
      if (staged.status !== "ready")
        throw createError({
          statusCode: 409,
          message: "All archive parts must finish uploading before ingestion.",
        });
      if (staged.parts) {
        const files = orderArchiveFiles(staged.parts);
        for (const file of files) {
          const fullPath = path.join(
            path.dirname(staged.staged_path),
            file.filename,
          );
          const size = (await fsp.stat(fullPath).catch(() => null))?.size;
          if (!file.complete || size !== file.totalSize)
            throw createError({
              statusCode: 409,
              message: `Archive part is incomplete or missing: ${file.filename}`,
            });
        }
        volumes = files.map((file) =>
          path.join(path.dirname(staged.staged_path), file.filename),
        );
      }
      sourcePath = volumes[0] ?? staged.staged_path;
      if (!fs.existsSync(sourcePath))
        throw createError({
          statusCode: 404,
          message: "Staged archive file is missing",
        });
      cleanupUploadDir = path.dirname(staged.staged_path);
      cleanupUploadId = staged.upload_id;
    } else if (body.sourcePath?.trim()) {
      sourcePath = body.sourcePath.trim();
      if (!fs.existsSync(sourcePath)) {
        throw createError({
          statusCode: 400,
          message: `Source path does not exist on server: ${sourcePath}`,
        });
      }
    } else {
      throw createError({
        statusCode: 400,
        message: "Either sourcePath or uploadId is required",
      });
    }

    if (advanceTrackHead && !track)
      throw createError({
        statusCode: 400,
        message: "Choose a track before requesting promotion.",
      });
    if (track && !advanceTrackHead && !(await casTrackExists(gameId, track)))
      throw createError({
        statusCode: 400,
        message:
          "This track does not exist. Create it first, or explicitly select this snapshot as its active version.",
      });
    const supportsPassword = archiveSupportsPassword(sourcePath);
    if (body.password !== undefined && !supportsPassword)
      throw createError({
        statusCode: 400,
        message: "Passwords are supported for ZIP, 7z and RAR archives.",
      });
    // Kept only in this task closure, never in the staged-upload row or task metadata.
    let passwordInput =
      body.password === undefined ? undefined : JSON.stringify(body.password);
    delete body.password;
    const loc = await resolveGameCasLocation(gameId);
    const casDir = loc.storeDir;
    await fsp.mkdir(casDir, { recursive: true });

    const args = ["ingest", sourcePath, "--store", casDir];
    if (passwordInput !== undefined) args.push("--password-stdin");
    for (const volume of volumes.slice(1)) args.push("--volume", volume);
    // In per-game stores, also write tracks/tags into refs.json; in shared stores,
    // per-game tracks/tags are stored exclusively in drop_cas.* so games never collide.
    if (loc.scope === "per-game") {
      if (track && advanceTrackHead) {
        args.push("--track", track);
      }
      for (const tag of tags) {
        args.push("--tag", tag);
      }
    }
    if (body.skipSpaceCheck) {
      args.push("--skip-space-check");
    }

    const label = path.basename(sourcePath);
    if (cleanupUploadId) {
      await saveStagedIngestOptions(cleanupUploadId, {
        track,
        tags,
        advanceTrackHead,
      });
      await setStagedUploadStatus(cleanupUploadId, "ingesting");
    }
    const taskRef: { id?: string } = {};
    let taskId: string;
    try {
      taskId = await taskHandler.create({
        taskGroup: "cas:ingest",
        acls: ["system:game:read"],
        name: `CAS ingest ${label} for ${game.mName}`,
        initialActions: [`Open Game:/admin/library/${gameId}`],
        async run({ progress, logger }) {
          logger.info(
            `Starting CAS ingest for ${game.mName} from ${sourcePath}`,
          );
          const report = casMaintenanceReporter(
            (update) => {
              progress(update.overall!);
              logger.info(
                { casProgress: update },
                `${update.phase}: ${update.completed} / ${update.total ?? "unknown"}`,
              );
            },
            undefined,
            ingestProgressStages,
          );
          report({ phase: "ingest.files", completed: 0, total: null });

          let ingestedTreeHash: string | undefined;
          try {
            await withCasStoreMutation(casDir, async (storeReservation) => {
              if (
                !(await prisma.game.findUnique({
                  where: { id: gameId },
                  select: { id: true },
                }))
              )
                throw createError({
                  statusCode: 404,
                  message: "Game was removed before ingestion started",
                });
              await runDownpourCas(
                args,
                (line) => {
                  logger.info(line);
                  const treeMatch = line.match(
                    /Ingested snapshot \(tree\):\s+([0-9a-f]{64})/,
                  );
                  if (treeMatch) {
                    ingestedTreeHash = treeMatch[1];
                  }
                  const match = line.match(/^Ingesting \[(\d+)\/(\d+)\]/);
                  if (match) {
                    const done = Number(match[1]);
                    const total = Number(match[2]);
                    if (total > 0) {
                      report({ phase: "ingest.files", completed: done, total });
                    }
                  }
                },
                { gameId, taskRef, storeReservation },
                passwordInput,
              );

              passwordInput = undefined;
              report({ phase: "ingest.references", completed: 0, total: 1 });
              await syncGameRefsToDb(
                gameId,
                ingestedTreeHash,
                {
                  track,
                  tags,
                  advanceTrackHead,
                },
                storeReservation,
              );
              report({ phase: "ingest.references", completed: 1, total: 1 });
            });
            await refreshGameCasStats(gameId, report);
            report({ phase: "ingest.cleanup", completed: 0, total: 1 });
            if (advanceTrackHead)
              broadcastClientEvent({
                type: "version_available",
                gameId,
                versionId: ingestedTreeHash,
              });

            // Delete staged upload archive ONLY after CAS ingest and DB sync succeeded.
            if (cleanupUploadDir && cleanupUploadId) {
              await fsp.rm(cleanupUploadDir, {
                recursive: true,
                force: true,
              });
              await deleteStagedUploadRow(cleanupUploadId);
              logger.info("Cleaned up staged upload archive.");
            }

            report({ phase: "ingest.cleanup", completed: 1, total: 1 });
            progress(100);
          } catch (err) {
            passwordInput = undefined;
            if (cleanupUploadId) {
              await setStagedUploadStatus(cleanupUploadId, "ready").catch(
                () => {},
              );
            }
            throw err;
          }
        },
      });
    } catch (error) {
      if (cleanupUploadId)
        await setStagedUploadStatus(cleanupUploadId, "ready");
      throw error;
    }
    taskRef.id = taskId;

    return { taskId };
  });
});
