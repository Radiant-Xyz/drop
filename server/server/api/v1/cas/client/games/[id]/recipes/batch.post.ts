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
import { Readable } from "node:stream";
import { casTransferLimits } from "~/utils/cas-transfer-limits";

const MAX_BATCH = 512;

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  const user = await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  await authorizeCasGame(user, gameId);
  setResponseHeader(h3, "Cache-Control", "private, no-store");
  const body = (await readBody<{ hashes?: string[] }>(h3)) ?? {};
  if (!Array.isArray(body.hashes))
    throw createError({ statusCode: 400, message: "Expected a hashes array" });
  const hashes = body.hashes;

  if (hashes.length === 0) {
    return send(h3, Buffer.from('{"recipes":{}}'), "application/json");
  }
  if (hashes.length > MAX_BATCH) {
    throw createError({
      statusCode: 400,
      message: `Batch size exceeds limit of ${MAX_BATCH}`,
    });
  }

  const unique = Array.from(new Set(hashes.map((h) => validateCasHash(h))));
  await authorizeCasResources(gameId, "recipes", unique);
  async function* recipes() {
    yield Buffer.from('{"recipes":{');
    let length = 14;
    for (let i = 0; i < unique.length; i++) {
      const hash = unique[i]!;
      const json = await readCasRecipeJson(gameId, hash);
      const key = Buffer.from(`${i ? "," : ""}"${hash}":`);
      length += key.length + json.length;
      if (length > casTransferLimits.recipe_batch_json_bytes)
        throw new Error("CAS recipe batch exceeds byte limit");
      yield key;
      yield json;
    }
    yield Buffer.from("}}");
  }
  setResponseHeader(h3, "Content-Type", "application/json");
  return sendStream(h3, Readable.from(recipes(), { objectMode: false }));
});
