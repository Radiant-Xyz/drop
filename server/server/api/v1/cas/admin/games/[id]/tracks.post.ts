import aclManager from "~/server/internal/acls";
import { upsertCasTrack } from "~/server/internal/cas/db";
import { broadcastClientEvent } from "~/server/internal/clients/events";
import {
  resolveGameCasLocation,
  runDownpourCas,
  validateCasHash,
  validateGameId,
  validateRefName,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const body = await readBody<{ name?: string; treeHash?: string }>(h3);
  const name = validateRefName(body?.name?.trim() ?? "");
  const treeHash = validateCasHash(body?.treeHash?.trim() ?? "");

  const { storeDir, scope } = await resolveGameCasLocation(gameId);
  const storeRefName = scope === "shared" ? `${gameId}__${name}` : name;

  await runDownpourCas(
    ["track", storeRefName, treeHash, "--store", storeDir],
    () => {},
  );
  await upsertCasTrack(gameId, name, treeHash);
  broadcastClientEvent({
    type: "version_available",
    gameId,
    versionId: treeHash,
  });

  return { ok: true, name, headTreeHash: treeHash };
});
