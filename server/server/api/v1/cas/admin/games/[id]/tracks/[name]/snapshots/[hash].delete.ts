import aclManager from "~/server/internal/acls";
import { removeSnapshotFromCasTrack } from "~/server/internal/cas/db";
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
  const treeHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  const result = await removeSnapshotFromCasTrack(gameId, trackName, treeHash);
  if (!result.ok) {
    if (result.reason === "not_found") {
      throw createError({
        statusCode: 404,
        statusMessage: `Track "${trackName}" not found.`,
      });
    }
    throw createError({
      statusCode: 400,
      statusMessage:
        "Cannot remove the active head snapshot from a track. Move the track head to another snapshot first.",
    });
  }

  return { ok: true, trackName, treeHash };
});
