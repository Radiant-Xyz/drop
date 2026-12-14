import { parseCasRefTarget } from "~/utils/cas-ref-target";
import aclManager from "~/server/internal/acls";
import {
  requireCasSnapshot,
  withCasGameTransaction,
  upsertCasTrack,
} from "~/server/internal/cas/db";
import { broadcastClientEvent } from "~/server/internal/clients/events";
import {
  resolveGameCasLocation,
  casStoreRefName,
  withCasStoreMutation,
  runDownpourCas,
  validateCasHash,
  validateGameId,
  validateRefName,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  let body;
  try {
    body = parseCasRefTarget(await readBody(h3));
  } catch (error) {
    throw createError({ statusCode: 400, message: (error as Error).message });
  }
  const name = validateRefName(body.name);
  const treeHash = validateCasHash(body.treeHash);

  const { storeDir, scope } = await resolveGameCasLocation(gameId);
  const storeRefName = casStoreRefName(gameId, name, scope === "shared");

  await withCasStoreMutation(storeDir, (storeReservation) =>
    withCasGameTransaction(gameId, async (tx) => {
      await requireCasSnapshot(gameId, treeHash, tx);
      await runDownpourCas(
        ["track", storeRefName, treeHash, "--store", storeDir],
        () => {},
        { gameId, taskRef: {}, storeReservation },
      );
      await upsertCasTrack(gameId, name, treeHash, tx);
    }),
  );
  broadcastClientEvent({
    type: "version_available",
    gameId,
    versionId: treeHash,
  });

  return { ok: true, name, headTreeHash: treeHash };
});
