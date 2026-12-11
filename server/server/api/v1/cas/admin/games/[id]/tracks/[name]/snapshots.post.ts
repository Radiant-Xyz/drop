import aclManager from "~/server/internal/acls";
import {
  addSnapshotToCasTrack,
  upsertCasTrack,
} from "~/server/internal/cas/db";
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
  const trackName = validateRefName(
    decodeURIComponent(getRouterParam(h3, "name") ?? ""),
  );
  const body = await readBody<{ treeHash?: string; setAsHead?: boolean }>(h3);
  const treeHash = validateCasHash(body?.treeHash ?? "");

  if (body?.setAsHead) {
    const loc = await resolveGameCasLocation(gameId);
    const cliRefName =
      loc.scope === "shared" ? `${gameId}__${trackName}` : trackName;
    await runDownpourCas(
      ["track", cliRefName, treeHash, "--store", loc.storeDir],
      () => {},
    );
    await upsertCasTrack(gameId, trackName, treeHash);
  } else {
    await addSnapshotToCasTrack(gameId, trackName, treeHash);
  }

  return { ok: true, trackName, treeHash, setAsHead: Boolean(body?.setAsHead) };
});
