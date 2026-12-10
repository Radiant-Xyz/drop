import { listCasGameState } from "~/server/internal/cas/db";
import { syncGameRefsToDb, validateGameId } from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";
import prisma from "~/server/internal/db/database";

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const game = await prisma.game.findUnique({
    where: { id: gameId },
    select: { id: true },
  });
  if (!game) throw createError({ statusCode: 404, message: "Game not found" });

  await syncGameRefsToDb(gameId);
  return await listCasGameState(gameId);
});
