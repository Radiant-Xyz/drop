import aclManager from "~/server/internal/acls";
import {
  getGameCasDir,
  refreshGameCasStats,
  runDownpourCas,
  syncGameRefsToDb,
  validateCasHash,
  validateGameId,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const treeHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  await runDownpourCas(
    ["delete-snapshot", treeHash, "--store", getGameCasDir(gameId)],
    () => {},
  );
  await syncGameRefsToDb(gameId);
  await refreshGameCasStats(gameId);

  return { deleted: true, treeHash };
});
