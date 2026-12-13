import aclManager from "~/server/internal/acls";
import {
  listCasGameState,
  listStagedUploadsForGame,
} from "~/server/internal/cas/db";
import {
  detectCasExecutables,
  getOrComputeGameCasStats,
  syncGameRefsToDb,
  resolveGameCasLocation,
  validateGameId,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:read"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  await syncGameRefsToDb(gameId);

  const [state, stats, stagedUploads] = await Promise.all([
    listCasGameState(gameId),
    getOrComputeGameCasStats(gameId),
    listStagedUploadsForGame(gameId),
  ]);

  const latestTreeHash = state.snapshots[0]?.treeHash;
  const detectedExecutables = latestTreeHash
    ? await detectCasExecutables(gameId, latestTreeHash)
    : [];

  return {
    ...state,
    storage: await resolveGameCasLocation(gameId).then(
      ({ scope, libraryId }) => ({ scope, libraryId }),
    ),
    stats,
    stagedUploads,
    detectedExecutables,
  };
});
