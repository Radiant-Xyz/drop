import {
  readCasRecipeJson,
  validateCasHash,
  validateGameId,
} from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const fileHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  const json = await readCasRecipeJson(gameId, fileHash);
  setResponseHeader(h3, "Content-Type", "application/json");
  return json;
});
