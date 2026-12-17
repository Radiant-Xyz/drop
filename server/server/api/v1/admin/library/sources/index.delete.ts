import { randomUUID } from "node:crypto";
import { type } from "arktype";
import { readDropValidatedBody, throwingArktype } from "~/server/arktype";
import { LibraryBackend } from "~/prisma/client/enums";
import aclManager from "~/server/internal/acls";
import {
  insertPendingCasLibraryDeletion,
  listPendingCasLibraryDeletions,
  type PendingCasLibraryDeletionRow,
} from "~/server/internal/cas/db";
import { startPendingCasLibraryDeletionTask } from "~/server/internal/cas/library-deletion";
import {
  extractLibraryBaseDir,
  hasOverlappingLibraryBaseDir,
  type CasPoolScope,
} from "~/server/internal/cas/pool-removal";
import { assertCasSourceIdle } from "~/server/internal/cas/store";
import prisma from "~/server/internal/db/database";
import libraryManager from "~/server/internal/library";

const DeleteLibrarySource = type({
  id: "string",
  "deleteFiles?": "boolean",
}).configure(throwingArktype);

export default defineEventHandler<{ body: typeof DeleteLibrarySource.infer }>(
  async (h3) => {
    const allowed = await aclManager.allowSystemACL(h3, [
      "library:sources:delete",
      "setup",
    ]);
    if (!allowed) throw createError({ statusCode: 403 });

    const body = await readDropValidatedBody(h3, DeleteLibrarySource);
    const deleteFiles = body.deleteFiles === true;

    let pendingDeletion:
      | Omit<PendingCasLibraryDeletionRow, "created_at">
      | undefined;

    await prisma.$transaction(async (tx) => {
      const source = await tx.$queryRawUnsafe<
        Array<{
          id: string;
          name: string;
          backend: LibraryBackend;
          options: unknown;
        }>
      >(
        `SELECT id, name, backend, options FROM "Library" WHERE id=$1 FOR UPDATE`,
        body.id,
      );
      if (!source.length)
        throw createError({ statusCode: 404, message: "Library not found." });

      const target = source[0]!;
      const games = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id FROM "Game" WHERE "libraryId"=$1 ORDER BY id FOR UPDATE`,
        body.id,
      );
      const gameIds = games.map((game) => game.id);
      assertCasSourceIdle(body.id, new Set(gameIds));

      const staged = await tx.$queryRawUnsafe<Array<{ upload_id: string }>>(
        `SELECT upload_id FROM drop_cas.staged_uploads JOIN "Game" ON game_id="Game".id
         WHERE "libraryId"=$1 LIMIT 1`,
        body.id,
      );
      if (staged.length)
        throw createError({
          statusCode: 409,
          message:
            "Finish or cancel staged uploads before removing this library.",
        });

      const isCas =
        target.backend === LibraryBackend.ContentAddressableStorage ||
        target.backend === LibraryBackend.SharedContentAddressableStorage;
      if (deleteFiles && !isCas) {
        throw createError({
          statusCode: 400,
          message: "Only CAS libraries support deleting files from disk.",
        });
      }

      if (deleteFiles && isCas) {
        const baseDir = extractLibraryBaseDir(target.options);
        if (!baseDir) {
          throw createError({
            statusCode: 400,
            message: "CAS library is missing a configured base directory.",
          });
        }

        const others = await tx.$queryRawUnsafe<
          Array<{ id: string; options: unknown }>
        >(`SELECT id, options FROM "Library" WHERE id <> $1`, body.id);
        const pendingDeletions = await listPendingCasLibraryDeletions(tx);
        const otherBaseDirs = [
          ...others
            .map((row) => extractLibraryBaseDir(row.options))
            .filter((dir): dir is string => dir !== null),
          ...pendingDeletions.map((row) => row.base_dir),
        ];

        if (await hasOverlappingLibraryBaseDir(baseDir, otherBaseDirs)) {
          throw createError({
            statusCode: 409,
            message:
              "Cannot delete pool files because another library or pending deletion shares or overlaps this directory.",
          });
        }

        const scope: CasPoolScope =
          target.backend === LibraryBackend.SharedContentAddressableStorage
            ? "shared"
            : "per-game";
        pendingDeletion = {
          id: randomUUID(),
          library_id: target.id,
          library_name: target.name,
          base_dir: baseDir,
          scope,
          game_ids: gameIds,
        };
        await insertPendingCasLibraryDeletion(pendingDeletion, tx);
      }

      // Database cascades detach catalog ownership. Pool files stay on disk
      // unless deleteFiles is explicitly requested and no other library shares the path.
      await tx.library.delete({ where: { id: body.id } });
    });

    libraryManager.removeLibrary(body.id);

    if (pendingDeletion) {
      const taskId = await startPendingCasLibraryDeletionTask({
        ...pendingDeletion,
        created_at: new Date(),
      });
      return {
        taskId,
        libraryName: pendingDeletion.library_name,
        baseDir: pendingDeletion.base_dir,
      };
    }

    return {};
  },
);
