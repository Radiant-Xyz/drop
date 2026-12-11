import aclManager from "~/server/internal/acls";
import { reorderCasTrackSnapshots } from "~/server/internal/cas/db";
import {
  validateCasHash,
  validateGameId,
  validateRefName,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const trackName = validateRefName(
    decodeURIComponent(getRouterParam(h3, "name") ?? ""),
  );
  const body = await readBody<{ treeHashes?: string[] }>(h3);
  if (!Array.isArray(body?.treeHashes)) {
    throw createError({
      statusCode: 400,
      statusMessage: "treeHashes array is required.",
    });
  }
  const cleaned = body.treeHashes.map((h) => validateCasHash(h));
  await reorderCasTrackSnapshots(gameId, trackName, cleaned);

  return { ok: true, trackName, treeHashes: cleaned };
});
