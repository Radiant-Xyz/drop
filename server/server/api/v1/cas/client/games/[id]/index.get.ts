import { authorizeCasGame } from "~/server/internal/cas/client-access";
import { listCasGameState } from "~/server/internal/cas/db";
import { syncGameRefsToDb, validateGameId } from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  const user = await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  await authorizeCasGame(user, gameId);
  setResponseHeader(h3, "Cache-Control", "private, no-store");

  await syncGameRefsToDb(gameId);
  return await listCasGameState(gameId);
});
