import {
  authorizeCasGame,
  authorizeCasResources,
} from "~/server/internal/cas/client-access";
import fsp from "node:fs/promises";
import {
  resolveCasObjectPath,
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
  const hashes = Array.isArray(body.hashes) ? body.hashes : [];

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
  const paths = await Promise.all(
    validated.map((h) => resolveCasObjectPath(gameId, h)),
  );

  const buffers = await Promise.all(paths.map((p) => fsp.readFile(p)));
  let totalLen = 0;
  for (const b of buffers) {
    totalLen += 4 + b.length;
  }

  const out = Buffer.allocUnsafe(totalLen);
  let offset = 0;
  for (const b of buffers) {
    out.writeUInt32LE(b.length, offset);
    offset += 4;
    b.copy(out, offset);
    offset += b.length;
  }

  return send(h3, out, "application/octet-stream");
});
