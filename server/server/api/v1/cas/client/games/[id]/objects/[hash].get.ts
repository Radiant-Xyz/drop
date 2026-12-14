import {
  authorizeCasGame,
  authorizeCasResources,
} from "~/server/internal/cas/client-access";
import fs from "node:fs";
import {
  resolveCasObjectPath,
  validateCasHash,
  validateGameId,
} from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  const user = await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  await authorizeCasGame(user, gameId);
  setResponseHeader(h3, "Cache-Control", "private, no-store");
  const objectHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  await authorizeCasResources(gameId, "objects", [objectHash]);
  const objPath = await resolveCasObjectPath(gameId, objectHash);
  setResponseHeader(h3, "Content-Type", "application/octet-stream");
  return sendStream(h3, fs.createReadStream(objPath));
});
