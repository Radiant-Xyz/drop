import { type } from "arktype";
import { GameType, LibraryBackend } from "~/prisma/client/enums";
import { readDropValidatedBody, throwingArktype } from "~/server/arktype";
import aclManager from "~/server/internal/acls";
import prisma from "~/server/internal/db/database";
import metadataHandler from "~/server/internal/metadata";

const CreateCasGameBody = type({
  libraryId: "string",
  name: "string",
  type: type.valueOf(GameType),
  "metadata?": {
    id: "string",
    sourceId: "string",
    name: "string",
  },
}).configure(throwingArktype);

export default defineEventHandler<{ body: typeof CreateCasGameBody.infer }>(
  async (h3) => {
    const allowed = await aclManager.allowSystemACL(h3, ["import:game:new"]);
    if (!allowed) throw createError({ statusCode: 403 });

    const body = await readDropValidatedBody(h3, CreateCasGameBody);
    const trimmedName = body.name.trim();
    if (!trimmedName) {
      throw createError({
        statusCode: 400,
        statusMessage: "Game name is required.",
      });
    }

    const library = await prisma.library.findUnique({
      where: { id: body.libraryId },
    });
    if (!library) {
      throw createError({
        statusCode: 404,
        statusMessage: "Library not found.",
      });
    }
    if (
      library.backend !== LibraryBackend.ContentAddressableStorage &&
      library.backend !== LibraryBackend.SharedContentAddressableStorage
    ) {
      throw createError({
        statusCode: 400,
        statusMessage:
          "Direct game creation is only supported for Per-Game CAS and Shared CAS libraries.",
      });
    }

    // Generate a unique virtual libraryPath within this CAS library (no disk folder needed).
    let candidatePath = trimmedName;
    let suffix = 2;
    while (
      await prisma.game.findUnique({
        where: {
          libraryKey: {
            libraryId: library.id,
            libraryPath: candidatePath,
          },
        },
        select: { id: true },
      })
    ) {
      candidatePath = `${trimmedName}-${suffix}`;
      suffix++;
    }

    const taskId = body.metadata
      ? await metadataHandler.createGame(
          body.metadata,
          library.id,
          candidatePath,
          body.type,
        )
      : await metadataHandler.createGameWithoutMetadata(
          library.id,
          candidatePath,
          body.type,
        );

    if (!taskId) {
      throw createError({
        statusCode: 400,
        statusMessage:
          "Duplicate metadata import. Choose a different metadata match or create without metadata.",
      });
    }

    return { taskId };
  },
);
