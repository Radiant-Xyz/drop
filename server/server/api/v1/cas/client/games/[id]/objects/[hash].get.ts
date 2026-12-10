import fs from "node:fs";
import {
  resolveCasObjectPath,
  validateCasHash,
  validateGameId,
} from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const objectHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  const objPath = await resolveCasObjectPath(gameId, objectHash);
  setResponseHeader(h3, "Content-Type", "application/octet-stream");
  setResponseHeader(h3, "Cache-Control", "public, max-age=31536000, immutable");
  return sendStream(h3, fs.createReadStream(objPath));
});
