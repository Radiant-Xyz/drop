import {
  authorizeCasGame,
  authorizeCasResources,
} from "~/server/internal/cas/client-access";
import { prepareCasObjectBatch } from "~/server/internal/cas/object-batch";
import {
  buildCasObjectPath,
  resolveGameCasDir,
  validateCasHash,
  validateGameId,
} from "~/server/internal/cas/store";
import { defineClientEventHandler } from "~/server/internal/clients/event-handler";

const MAX_BATCH = 512;

/**
 * Batch-download up to 512 framed CAS objects in a single authenticated HTTP response.
 *
 * Binary wire format (repeated `hashes.length` times, in the exact request order):
 *   [u32 little-endian byte_len][framed DCAS object bytes]
 */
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
    return send(h3, Buffer.alloc(0), "application/octet-stream");
  }
  if (hashes.length > MAX_BATCH) {
    throw createError({
      statusCode: 400,
      message: `Batch size exceeds limit of ${MAX_BATCH}`,
    });
  }

  const validated = hashes.map((h) => validateCasHash(h));
  await authorizeCasResources(gameId, "objects", validated);
  const dir = await resolveGameCasDir(gameId);
  const paths = validated.map((hash) => buildCasObjectPath(dir, hash));

  const { stream, length } = await prepareCasObjectBatch(paths);
  setResponseHeader(h3, "Content-Type", "application/octet-stream");
  setResponseHeader(h3, "Content-Length", length);
  return sendStream(h3, stream);
});
