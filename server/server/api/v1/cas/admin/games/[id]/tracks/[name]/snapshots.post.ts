import { parseCasRefTarget } from "~/utils/cas-ref-target";
import aclManager from "~/server/internal/acls";
import {
  addSnapshotToCasTrack,
  requireCasSnapshot,
  withCasGameTransaction,
  upsertCasTrack,
} from "~/server/internal/cas/db";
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
  const trackName = validateRefName(
    decodeURIComponent(getRouterParam(h3, "name") ?? ""),
  );
  let body;
  try {
    body = parseCasRefTarget(await readBody(h3));
  } catch (error) {
    throw createError({ statusCode: 400, message: (error as Error).message });
  }
  const treeHash = validateCasHash(body.treeHash);
  const loc = await resolveGameCasLocation(gameId);
  await withCasStoreMutation(loc.storeDir, (storeReservation) =>
    withCasGameTransaction(gameId, async (tx) => {
      await requireCasSnapshot(gameId, treeHash, tx);
      const tracks = await tx.$queryRawUnsafe<Array<{ name: string }>>(
        `SELECT name FROM drop_cas.tracks WHERE game_id=$1 AND name=$2`,
        gameId,
        trackName,
      );
      if (!tracks.length)
        throw createError({ statusCode: 404, message: "Track not found" });
      if (body.setAsHead) {
        const cliRefName = casStoreRefName(
          gameId,
          trackName,
          loc.scope === "shared",
        );
        await runDownpourCas(
          ["track", cliRefName, treeHash, "--store", loc.storeDir],
          () => {},
          { gameId, taskRef: {}, storeReservation },
        );
        await upsertCasTrack(gameId, trackName, treeHash, tx);
      } else {
        await addSnapshotToCasTrack(gameId, trackName, treeHash, tx);
      }
    }),
  );

  return { ok: true, trackName, treeHash, setAsHead: Boolean(body?.setAsHead) };
});
