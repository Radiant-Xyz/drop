import {
  readCasTreeJson,
  validateCasHash,
  validateGameId,
} from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const treeHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  const json = await readCasTreeJson(gameId, treeHash);
  setResponseHeader(h3, "Content-Type", "application/json");
  setResponseHeader(h3, "Cache-Control", "public, max-age=31536000, immutable");
  return json;
});
