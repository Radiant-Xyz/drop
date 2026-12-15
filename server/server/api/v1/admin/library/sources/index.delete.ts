import { type } from "arktype";
import { readDropValidatedBody, throwingArktype } from "~/server/arktype";
import aclManager from "~/server/internal/acls";
import prisma from "~/server/internal/db/database";
import { assertCasSourceIdle } from "~/server/internal/cas/store";
import libraryManager from "~/server/internal/library";

const DeleteLibrarySource = type({
  id: "string",
}).configure(throwingArktype);

export default defineEventHandler<{ body: typeof DeleteLibrarySource.infer }>(
  async (h3) => {
    const allowed = await aclManager.allowSystemACL(h3, [
      "library:sources:delete",
      "setup",
    ]);
    if (!allowed) throw createError({ statusCode: 403 });

    const body = await readDropValidatedBody(h3, DeleteLibrarySource);

    await prisma.$transaction(async (tx) => {
      const source = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id FROM "Library" WHERE id=$1 FOR UPDATE`,
        body.id,
      );
      if (!source.length)
        throw createError({ statusCode: 404, message: "Library not found." });
      const games = await tx.$queryRawUnsafe<Array<{ id: string }>>(
        `SELECT id FROM "Game" WHERE "libraryId"=$1 ORDER BY id FOR UPDATE`,
        body.id,
      );
      assertCasSourceIdle(body.id, new Set(games.map((game) => game.id)));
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
      // Database cascades detach catalog ownership. Pool files may be shared
      // with another source and must survive source removal.
      await tx.library.delete({ where: { id: body.id } });
    });

    libraryManager.removeLibrary(body.id);
  },
);
