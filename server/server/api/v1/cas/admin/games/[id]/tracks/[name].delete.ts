import aclManager from "~/server/internal/acls";
import { deleteCasTrack } from "~/server/internal/cas/db";
import {
  resolveGameCasLocation,
  casStoreRefName,
  runDownpourCas,
  withCasStoreMutation,
  validateGameId,
  validateRefName,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const name = validateRefName(
    decodeURIComponent(getRouterParam(h3, "name") ?? ""),
  );

  const { storeDir, scope } = await resolveGameCasLocation(gameId);
  const storeRefName = casStoreRefName(gameId, name, scope === "shared");
  await withCasStoreMutation(storeDir, async (storeReservation) => {
    await runDownpourCas(
      ["delete-ref", "track", storeRefName, "--store", storeDir],
      () => {},
      { gameId, taskRef: {}, storeReservation },
    );
    await deleteCasTrack(gameId, name);
  });
  return { ok: true };
});
