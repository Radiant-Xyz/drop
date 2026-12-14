import {
  authorizeCasGame,
  authorizeCasResources,
} from "~/server/internal/cas/client-access";
import {
  readCasRecipeJson,
  validateCasHash,
  validateGameId,
} from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  const user = await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  await authorizeCasGame(user, gameId);
  setResponseHeader(h3, "Cache-Control", "private, no-store");
  const fileHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  await authorizeCasResources(gameId, "recipes", [fileHash]);
  const json = await readCasRecipeJson(gameId, fileHash);
  setResponseHeader(h3, "Content-Type", "application/json");
  return json;
});
