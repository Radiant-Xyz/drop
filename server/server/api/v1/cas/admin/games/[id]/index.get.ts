import aclManager from "~/server/internal/acls";
import {
  listCasGameState,
  listStagedUploadsForGame,
} from "~/server/internal/cas/db";
import {
  detectCasExecutables,
  getGameCasStatsNonBlocking,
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
  const statsMode = getQuery(h3).stats;

  const [state, statsResult, stagedUploads] = await Promise.all([
    listCasGameState(gameId),
    statsMode === "async"
      ? getGameCasStatsNonBlocking(gameId)
      : getOrComputeGameCasStats(gameId).then((stats) => ({
          stats,
          refreshing: false,
          progress: null,
        })),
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
    stats: statsResult.stats,
    statsRefreshing: statsResult.refreshing,
    statsProgress: statsResult.progress,
    stagedUploads,
    detectedExecutables,
  };
});
