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

const MAX_BATCH = 512;

export default defineClientEventHandler(async (h3, { fetchUser }) => {
  const user = await fetchUser();
  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  await authorizeCasGame(user, gameId);
  setResponseHeader(h3, "Cache-Control", "private, no-store");
  const body = (await readBody<{ hashes?: string[] }>(h3)) ?? {};
  const hashes = Array.isArray(body.hashes) ? body.hashes : [];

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
  const chunks: Buffer[] = [Buffer.from('{"recipes":{')];
  const results = await Promise.all(
    unique.map(async (hash) => ({
      hash,
      buf: await readCasRecipeJson(gameId, hash),
    })),
  );
  for (let i = 0; i < results.length; i++) {
    const { hash, buf } = results[i]!;
    if (i > 0) chunks.push(Buffer.from(","));
    chunks.push(Buffer.from(`"${hash}":`));
    chunks.push(buf);
  }
  chunks.push(Buffer.from("}}"));

  return send(h3, Buffer.concat(chunks), "application/json");
});
