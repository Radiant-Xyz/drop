import {
  authorizeCasGame,
  authorizeCasResources,
} from "~/server/internal/cas/client-access";
import {
  readCasTreeJson,
  validateCasHash,
  validateGameId,
} from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  const user = await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  await authorizeCasGame(user, gameId);
  setResponseHeader(h3, "Cache-Control", "private, no-store");
  const treeHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  await authorizeCasResources(gameId, "trees", [treeHash]);
  const json = await readCasTreeJson(gameId, treeHash);
  setResponseHeader(h3, "Content-Type", "application/json");
  return json;
});
