import aclManager from "~/server/internal/acls";
import prisma from "~/server/internal/db/database";
import {
  refreshGameCasStats,
  resolveGameCasLocation,
  runDownpourCas,
  syncGameRefsToDb,
  validateCasHash,
  validateGameId,
  withCasStoreMutation,
} from "~/server/internal/cas/store";

export default defineEventHandler(async (h3) => {
  const allowed = await aclManager.allowSystemACL(h3, ["game:update"]);
  if (!allowed) throw createError({ statusCode: 403 });

  const gameId = validateGameId(getRouterParam(h3, "id") ?? "");
  const treeHash = validateCasHash(getRouterParam(h3, "hash") ?? "");

  const loc = await resolveGameCasLocation(gameId);
  await withCasStoreMutation(loc.storeDir, async (storeReservation) => {
    await prisma.$executeRawUnsafe(
      `DELETE FROM drop_cas.track_snapshots WHERE game_id = $1 AND tree_hash = $2`,
      gameId,
      treeHash,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM drop_cas.tracks WHERE game_id = $1 AND head_tree_hash = $2`,
      gameId,
      treeHash,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM drop_cas.tags WHERE game_id = $1 AND tree_hash = $2`,
      gameId,
      treeHash,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM drop_cas.snapshots WHERE game_id = $1 AND tree_hash = $2`,
      gameId,
      treeHash,
    );
    await prisma.$executeRawUnsafe(
      `DELETE FROM drop_cas.launch_profile_assignments WHERE game_id = $1 AND ref_kind = 'snapshot' AND ref_key = $2`,
      gameId,
      treeHash,
    );

    // Only delete the tree from disk if no other game in a shared pool still references it
    const remaining = await prisma.$queryRawUnsafe<Array<{ cnt: string }>>(
      `SELECT COUNT(*)::text AS cnt FROM drop_cas.snapshots WHERE tree_hash = $1`,
      treeHash,
    );
    if (Number(remaining[0]?.cnt ?? "0") === 0) {
      await runDownpourCas(
        ["delete-snapshot", treeHash, "--store", loc.storeDir],
        () => {},
        { gameId, taskRef: {}, storeReservation },
      );
    }
    await syncGameRefsToDb(gameId);
  });
  await refreshGameCasStats(gameId);

  return { deleted: true, treeHash };
});
